/**
 * Creating the Baileys socket and the linking ritual. **Deliberately excluded
 * from coverage**: it is a thin wrapper over external I/O. Every piece of logic
 * that can be tested lives in `mapping.ts`, `ingest.ts`, `drainer.ts` and
 * `queries.ts`.
 */
import { CoreError } from './errors.ts';
import { mkdir } from 'node:fs/promises';
import makeWASocket, {
  DisconnectReason,
  fetchLatestWaWebVersion,
  useMultiFileAuthState,
  type UserFacingSocketConfig,
  type WASocket
} from 'baileys';
import qrcode from 'qrcode-terminal';

const LEVELS = ['trace', 'debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LEVELS)[number];
type Level = LogLevel;

/** `ILogger` is not re-exported from the package root: it is derived from the
 *  socket config itself, to avoid a deep import that breaks on the next
 *  release. */
export type BaileysLogger = NonNullable<UserFacingSocketConfig['logger']>;

/**
 * Baileys wants an `ILogger`. Instead of adding `pino` just for this, it goes
 * to `console`, filtered by level: at `info` the history sync prints thousands
 * of lines and buries anything that matters.
 */
export function consoleLogger(level: Level = 'warn'): BaileysLogger {
  const threshold = LEVELS.indexOf(level);
  const emit =
    (name: Level) =>
    (obj: unknown, msg?: string): void => {
      if (LEVELS.indexOf(name) < threshold) {
        return;
      }
      console.log(`[baileys:${name}] ${msg ?? ''}`, obj ?? '');
    };
  const logger: BaileysLogger = {
    level,
    child: () => logger,
    trace: emit('trace'),
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error')
  };
  return logger;
}

/**
 * **`creds.registered` is NOT enough to tell whether there is a session.**
 * Baileys sets that flag in a single place (`link_code_companion_reg`,
 * `Socket/messages-recv.js`): the 8-character code path. An account linked by
 * QR keeps it `false` **forever**, so using it alone as the gate leaves the bot
 * saying "unlinked" about a perfectly live session. `creds.me` is what either
 * path writes when pairing completes. Both are checked: on the code path there
 * is a window between `registered` turning `true` and `me` arriving in which a
 * restart would only see the flag.
 */
function hasSession(creds: { registered: boolean; me?: unknown }): boolean {
  return creds.registered || creds.me !== undefined;
}

/**
 * Is there a linked session? Asked **before** opening the socket: an unlinked
 * bot has no business hitting WhatsApp's servers in a loop — it waits until
 * someone links the account.
 */
export async function authRegistered(dir: string): Promise<boolean> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const { state } = await useMultiFileAuthState(dir);
  return hasSession(state.creds);
}

export interface SocketBundle {
  sock: WASocket;
  saveCreds: () => Promise<void>;
  /** `true` if there is already a session: without it there is no telling whether to show a QR. */
  registered: boolean;
}

export interface SocketOptions {
  /** Ask for the full history. Default `false`. */
  syncFullHistory?: boolean;
}

export async function createSocket(
  dir: string,
  logger: BaileysLogger,
  options: SocketOptions = {}
): Promise<SocketBundle> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  // The version comes from web.whatsapp.com, not from the Baileys repo: when
  // WhatsApp bumps its version and Baileys is slow to publish it, the login is
  // rejected with 405. If the fetch fails, Baileys uses its own.
  const { version } = await fetchLatestWaWebVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    // With the full history sync the whole archive comes in; without it, only
    // new messages. Whoever configures the account decides.
    syncFullHistory: options.syncFullHistory ?? false,
    markOnlineOnConnect: false
  });

  return { sock, saveCreds, registered: hasSession(state.creds) };
}

const LINK_TIMEOUT_MS = 5 * 60 * 1000;
const PAIRING_DELAY_MS = 3000;

/** What `linkInteractive` prints on the terminal while linking. */
export interface LinkPrompts {
  /** Above each QR. */
  scanQr: string;
  /** The 8-character code for `phone`. */
  pairingCode: (phone: string, code: string) => string;
  /** The phone scanned the QR and the socket reconnects to finish pairing. */
  qrAccepted: string;
}

const DEFAULT_LINK_PROMPTS: LinkPrompts = {
  scanQr: '\nScan this QR from the phone (WhatsApp → Linked devices):\n',
  pairingCode: (phone, code) => `\n  Linking code for ${phone}: ${code}\n`,
  qrAccepted: '\nQR accepted — reconnecting to finish pairing…\n'
};

export interface LinkOptions {
  authDir: string;
  /** With a phone, an 8-character code instead of a QR. */
  phone?: string;
  history?: { syncFull: boolean };
  /** Each new QR, after printing it on the terminal. `sequence` counts from 1. */
  onQr?: (qr: string, sequence: number) => void;
  /** The account is linked, before the socket closes. */
  onLinked?: () => void;
  /** Terminal texts; English by default. */
  prompts?: Partial<LinkPrompts>;
}

/**
 * Interactive linking, run with the phone at hand. The QR is printed on the
 * terminal (and passed to `onQr`) and regenerates by itself when it expires
 * (~20-60 s). With `phone` the 8-character code is used instead, which does not
 * race the QR's TTL.
 *
 * **Pairing does NOT end when the phone scans the QR.** WhatsApp cuts the
 * stream with `515 restart required`, and only on the next reconnection does
 * the handshake complete and `creds.registered` turn `true`. Treating that
 * close as a failure leaves the credentials half-written: `me` set but
 * `registered: false`, so `authRegistered` says "unlinked" and the bot refuses
 * to start although the QR was scanned fine. That is why the 515 is a normal
 * step of the ritual and not an error.
 */
export function linkInteractive({
  authDir: dir,
  phone,
  history,
  onQr,
  onLinked,
  prompts
}: LinkOptions): Promise<void> {
  const text = { ...DEFAULT_LINK_PROMPTS, ...prompts };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new CoreError('link_timeout', 'linking timed out after 5 minutes'));
    }, LINK_TIMEOUT_MS);

    const finish = (fn: () => void): void => {
      clearTimeout(timer);
      fn();
    };

    let qrSequence = 0;

    const attempt = async (): Promise<void> => {
      const { sock, saveCreds, registered } = await createSocket(dir, consoleLogger('warn'), {
        syncFullHistory: history?.syncFull ?? false
      });
      sock.ev.on('creds.update', () => void saveCreds());

      if (phone !== undefined && !registered) {
        setTimeout(() => {
          void sock
            .requestPairingCode(phone.replace(/\D/g, ''))
            .then(code => console.log(text.pairingCode(phone, code)))
            .catch((err: unknown) =>
              finish(() => reject(err instanceof Error ? err : new Error(String(err))))
            );
        }, PAIRING_DELAY_MS);
      }

      sock.ev.on('connection.update', update => {
        if (update.qr !== undefined && phone === undefined) {
          qrSequence += 1;
          console.log(text.scanQr);
          qrcode.generate(update.qr, { small: true });
          onQr?.(update.qr, qrSequence);
        }
        if (update.connection === 'open') {
          onLinked?.();
          void sock.end(undefined);
          finish(() => resolve());
        }
        if (update.connection === 'close' && !update.qr) {
          const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)
            ?.output?.statusCode;
          if (code === DisconnectReason.restartRequired) {
            console.log(text.qrAccepted);
            attempt().catch((err: unknown) =>
              finish(() => reject(err instanceof Error ? err : new Error(String(err))))
            );
            return;
          }
          const reason = update.lastDisconnect?.error?.message ?? null;
          finish(() =>
            reject(new CoreError('link_closed', `linking closed: ${reason ?? 'no detail'}`, { reason }))
          );
        }
      });
    };

    attempt().catch((err: unknown) =>
      finish(() => reject(err instanceof Error ? err : new Error(String(err))))
    );
  });
}
