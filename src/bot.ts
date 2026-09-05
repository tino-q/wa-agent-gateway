/**
 * The bot: listens to WhatsApp and writes to the database. `createBot` has no
 * effects on import and does not touch the process (signals, exit, closing the
 * database): that belongs to the host that starts it.
 *
 * **Deliberately excluded from coverage**: there is only event and interval
 * wiring here. Every decision that can go wrong lives in a pure module or one
 * tested against the database — `mapping.ts`, `ingest.ts`, `drainer.ts`,
 * `store.ts`.
 */
import { DisconnectReason, downloadMediaMessage, proto, type WAMessage, type WASocket } from 'baileys';
import { consoleLog, consoleNotifier, type CoreConfig } from './config.ts';
import { coreDb } from './db.ts';
import { CoreError } from './errors.ts';
import { drainMediaQueue, type MediaDownloader } from './drainer.ts';
import { emptyCounters, ingestBatch, ingestChats, ingestMessage, type IngestDeps } from './ingest.ts';
import { decodeBytes, normalizeJid } from './mapping.ts';
import { dispatchNext, markInterruptedSendsUncertain, outgoingContent, typingMs } from './outbox.ts';
import { exhaustedNotice, transcribeNext } from './transcription.ts';
import { consoleLogger, authRegistered, createSocket } from './socket.ts';
import { assertSearchConfig, DEFAULT_SEARCH_CONFIG } from './queries.ts';
import { heartbeat, logEvent, phoneJidForLid } from './store.ts';

const HEARTBEAT_MS = 5 * 60 * 1000;
const DRAIN_MS = 60 * 1000;
const TRANSCRIBE_MS = 30 * 1000;
/** Cap of audios per round: a backlog is spread over several, like the media queue. */
const TRANSCRIBE_MAX_PER_TICK = 20;
const RECONNECT_BASE_MS = 5000;
const RECONNECT_MAX_MS = 5 * 60 * 1000;
const UNLINKED_RETRY_MS = 60 * 1000;
/** Live messages of this session, to download their media without depending
 *  on the `raw` round-trip through jsonb. Bounded: it is a cache, not a store. */
const LIVE_CACHE_MAX = 500;

/** What tests replace: opening the socket, checking for a session, downloading media. */
export interface BotSeams {
  createSocket: typeof createSocket;
  authRegistered: typeof authRegistered;
  downloadMedia: typeof downloadMediaMessage;
}

export interface Bot {
  /** Starts the intervals, beats and opens the connection. Once per bot: a
   *  second `start()`, or one after `stop()`, rejects without touching anything. */
  start(): Promise<void>;
  /** Cancels intervals and pending retries, waits for the send in progress and
   *  closes the socket. Does not close the database or end the process: that is
   *  the host's job. */
  stop(): Promise<void>;
}

export function createBot(config: CoreConfig, seams: Partial<BotSeams> = {}): Bot {
  const seam: BotSeams = { createSocket, authRegistered, downloadMedia: downloadMediaMessage, ...seams };
  const SLUG = config.account;
  const ctx = coreDb(config.db, config.schema);
  const notify = config.notifier ?? consoleNotifier(SLUG);
  const logger = consoleLogger(config.logLevel ?? 'warn');

  const chatNames = new Map<string, string>();
  const liveMessages = new Map<string, WAMessage>();

  let sock: WASocket | null = null;
  let connectionState = 'starting';
  let reconnectAttempts = 0;
  let draining = false;
  let transcribing = false;
  let warnedUnavailable = false;
  let stopping = false;
  let outgoingWork: Promise<void> | null = null;

  const log = config.log ?? consoleLog(SLUG);

  function cacheKey(chatJid: string, id: string, fromMe: boolean): string {
    return `${chatJid}|${id}|${fromMe ? '1' : '0'}`;
  }

  function remember(msg: WAMessage): void {
    if (!msg.key.remoteJid || !msg.key.id) {
      return;
    }
    const key = cacheKey(msg.key.remoteJid, msg.key.id, msg.key.fromMe === true);
    liveMessages.set(key, msg);
    if (liveMessages.size > LIVE_CACHE_MAX) {
      const oldest = liveMessages.keys().next();
      if (!oldest.done) {
        liveMessages.delete(oldest.value);
      }
    }
  }

  const deps: IngestDeps = {
    ...ctx,
    slug: SLUG,
    resolvePn: async lid =>
      (await sock?.signalRepository.lidMapping.getPNForLID(lid).catch(() => null)) ??
      phoneJidForLid(ctx, SLUG, normalizeJid(lid)),
    chatName: jid => chatNames.get(jid) ?? null,
    now: () => new Date()
  };

  /**
   * The retry (`updateMediaMessage`) asks **the original sender's device** for
   * the file, not the linked phone: it only works if the sender still has it
   * and is online. Explicitly best-effort.
   */
  const download: MediaDownloader = async job => {
    const live = liveMessages.get(cacheKey(job.chat_jid, job.id, job.from_me));
    const message = live ?? (decodeBytes(job.raw) as WAMessage);
    const current = sock;
    return seam.downloadMedia(
      message,
      'buffer',
      {},
      {
        logger,
        reuploadRequest: msg => (current ? current.updateMediaMessage(msg) : Promise.resolve(msg))
      }
    );
  };

  function syncTypeName(value: number | null | undefined): string {
    if (value === null || value === undefined) {
      return 'unknown';
    }
    return proto.HistorySync.HistorySyncType[value] ?? String(value);
  }

  function wire(socket: WASocket, saveCreds: () => Promise<void>): void {
    socket.ev.on('creds.update', () => void saveCreds());

    socket.ev.on('connection.update', update => {
      const { connection, lastDisconnect } = update;
      if (connection === 'open') {
        connectionState = 'connected';
        reconnectAttempts = 0;
        log('connected');
        void logEvent(ctx, { slug: SLUG, type: 'connected' });
        return;
      }
      if (connection !== 'close') {
        return;
      }

      const code = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output
        ?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        // WhatsApp unlinked the device (or it was idle for more than 14 days).
        // A restart does NOT fix this: the account has to be linked again.
        connectionState = 'logged_out';
        sock = null;
        log('LOGGED OUT — the account has to be linked again with the phone');
        void logEvent(ctx, { slug: SLUG, type: 'logged_out' });
        notify({
          code: 'logged_out',
          message: 'session closed by WhatsApp: link the account again with the phone',
          details: { account: SLUG }
        });
        return;
      }

      connectionState = 'disconnected';
      sock = null;
      void logEvent(ctx, { slug: SLUG, type: 'disconnected', metadata: { code: code ?? null } });
      if (stopping) {
        return;
      }
      reconnectAttempts += 1;
      const delay = Math.min(RECONNECT_BASE_MS * 2 ** (reconnectAttempts - 1), RECONNECT_MAX_MS);
      log(`disconnected (code ${code ?? '?'}) — retrying in ${Math.round(delay / 1000)}s`);
      if (reconnectAttempts === 5) {
        notify({
          code: 'disconnected_long',
          message: `disconnected for a while (code ${code ?? '?'}), still retrying`,
          details: { account: SLUG, statusCode: code ?? null }
        });
      }
      retryLater(delay);
    });

    // Arrives in SEVERAL events, with different `syncType`s, over minutes or
    // hours. The counters per syncType are the only record of how much came in.
    socket.ev.on('messaging-history.set', payload => {
      void (async () => {
        const chats = await ingestChats(deps, payload.chats);
        for (const chat of payload.chats) {
          if (chat.id && chat.name) {
            chatNames.set(chat.id, chat.name);
          }
        }
        const counters =
          payload.messages.length > 0 ? await ingestBatch(deps, payload.messages) : emptyCounters();
        log(
          `history sync ${syncTypeName(payload.syncType)}: ${chats} chats, ${counters.inserted} new messages`
        );
        await logEvent(ctx, {
          slug: SLUG,
          type: 'history_sync',
          metadata: {
            syncType: syncTypeName(payload.syncType),
            chats,
            received: payload.messages.length,
            ...counters
          }
        });
      })();
    });

    socket.ev.on('messaging-history.status', status => {
      void logEvent(ctx, {
        slug: SLUG,
        type: 'history_status',
        metadata: {
          syncType: syncTypeName(status.syncType),
          status: status.status,
          explicit: status.explicit
        }
      });
    });

    socket.ev.on('chats.upsert', chats => {
      for (const chat of chats) {
        if (chat.id && chat.name) {
          chatNames.set(chat.id, chat.name);
        }
      }
      void ingestChats(deps, chats);
    });

    // `type` can only be `notify` (a new message) or `append` (the server
    // completes one we already had): both are ingested the same way.
    socket.ev.on('messages.upsert', ({ messages }) => {
      for (const msg of messages) {
        remember(msg);
        if (msg.pushName && msg.key.remoteJid && !msg.key.fromMe && !msg.key.remoteJid.endsWith('@g.us')) {
          chatNames.set(msg.key.remoteJid, chatNames.get(msg.key.remoteJid) ?? msg.pushName);
        }
      }
      void ingestBatch(deps, messages);
    });
  }

  async function connect(): Promise<void> {
    if (stopping) {
      return;
    }
    try {
      if (!(await seam.authRegistered(config.authDir))) {
        connectionState = 'unlinked';
        log('unlinked — link the account with the phone at hand; retrying in 60s');
        retryLater(UNLINKED_RETRY_MS);
        return;
      }
      const bundle = await seam.createSocket(config.authDir, logger, {
        syncFullHistory: config.history?.syncFull ?? false
      });
      // `stop()` arrived while it was opening: nobody else will close this socket.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- `stop()` changes it during the await
      if (stopping) {
        await bundle.sock.end(undefined);
        return;
      }
      sock = bundle.sock;
      connectionState = 'connecting';
      wire(bundle.sock, bundle.saveCreds);
    } catch (err) {
      // Starting cannot crash the process: a supervisor would restart it in a
      // loop, and a watchdog would see an intermittent heartbeat instead of a
      // clear state.
      connectionState = 'start_failed';
      log(`could not open the socket: ${err instanceof Error ? err.message : String(err)}`);
      retryLater(RECONNECT_MAX_MS);
    }
  }

  async function drain(): Promise<void> {
    if (draining || sock === null) {
      return;
    }
    draining = true;
    try {
      const result = await drainMediaQueue({
        ...ctx,
        slug: SLUG,
        root: config.mediaDir,
        names: config.mediaNames,
        download,
        now: () => new Date(),
        log: message => log(message, 'media')
      });
      if (result.downloaded > 0 || result.failed > 0) {
        log(`media: ${result.downloaded} downloaded, ${result.failed} failed`);
      }
    } catch (err) {
      log(`the whole media queue failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      draining = false;
    }
  }

  /**
   * Transcription worker, deliberately apart from the drainer. A hung model
   * (remote API or local server) only stalls this round — never downloads or
   * ingestion — and it needs no open socket: it works on `audio` in the database.
   */
  async function transcribe(): Promise<void> {
    if (transcribing || stopping) {
      return;
    }
    transcribing = true;
    try {
      const transcribers = config.transcribers?.() ?? {};
      const missing = transcribers.b?.unavailable;
      if (missing && !warnedUnavailable) {
        warnedUnavailable = true;
        log(`transcription B disabled (only A runs): ${missing}`);
      } else if (!missing) {
        warnedUnavailable = false;
      }
      for (let i = 0; i < TRANSCRIBE_MAX_PER_TICK; i += 1) {
        const outcome = await transcribeNext(
          {
            ...ctx,
            transcribers,
            now: () => new Date(),
            log: message => log(message, 'transcription'),
            notify,
            onExhausted: e => notify(exhaustedNotice(e))
          },
          SLUG
        );
        if (outcome === null) {
          break;
        }
      }
    } catch (err) {
      log(`the transcription worker failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      transcribing = false;
    }
  }

  function dispatchOutgoing(): void {
    const current = sock;
    if (stopping || outgoingWork || !current || connectionState !== 'connected') {
      return;
    }
    outgoingWork = dispatchNext({
      ...ctx,
      slug: SLUG,
      now: () => new Date(),
      beforeDispatch: config.beforeDispatch,
      send: async job => {
        // Before "typing": an unusable attachment shows no presence and no wait, and ends `failed`.
        const content = outgoingContent(job, config.mediaDir);
        // Cosmetic: if presence fails the message goes out anyway; it cannot make it uncertain.
        try {
          await current.sendPresenceUpdate('composing', job.chat_jid);
          await new Promise(resolve => setTimeout(resolve, typingMs(job.body)));
          await current.sendPresenceUpdate('paused', job.chat_jid);
        } catch (error) {
          log(`could not show "typing": ${String(error)}`);
        }
        const message = await current.sendMessage(job.chat_jid, content, {
          messageId: job.message_id
        });
        if (!message) {
          throw new CoreError('send_no_message', 'WhatsApp returned no message; outcome uncertain');
        }
        return message;
      },
      archive: async message => {
        const result = await ingestMessage(deps, message);
        if (result.kind !== 'inserted' && result.kind !== 'duplicate') {
          throw new CoreError('archive_rejected', `message not archived: ${JSON.stringify(result)}`, {
            detail: JSON.stringify(result)
          });
        }
      }
    })
      .catch(error => log(`sending failed: ${String(error)}`))
      .finally(() => {
        outgoingWork = null;
      });
  }

  let started = false;
  const intervals: ReturnType<typeof setInterval>[] = [];
  /** Pending connection retries: `stop()` cancels them. */
  const retries = new Set<ReturnType<typeof setTimeout>>();

  function retryLater(delay: number): void {
    if (stopping) {
      return;
    }
    const timer = setTimeout(() => {
      retries.delete(timer);
      void connect();
    }, delay);
    retries.add(timer);
  }

  async function start(): Promise<void> {
    if (started) {
      throw new Error('this bot already started: to start again, create another one with createBot');
    }
    if (stopping) {
      throw new Error('this bot was stopped: to start, create another one with createBot');
    }
    started = true;
    // Before intervals and socket: with search misconfigured the bot does not start.
    await assertSearchConfig(ctx, config.search?.config ?? DEFAULT_SEARCH_CONFIG);
    // Before the dispatcher exists: a send left `sending` by a previous process becomes `uncertain`.
    await markInterruptedSendsUncertain(ctx, SLUG);
    intervals.push(
      setInterval(dispatchOutgoing, 1000),
      setInterval(() => void heartbeat(ctx, SLUG, connectionState).catch(() => undefined), HEARTBEAT_MS),
      setInterval(() => void drain(), DRAIN_MS),
      setInterval(() => void transcribe(), TRANSCRIBE_MS)
    );
    log(`starting (media in ${config.mediaDir})`);
    await heartbeat(ctx, SLUG, connectionState);
    await connect();
  }

  async function stop(): Promise<void> {
    stopping = true;
    intervals.forEach(timer => clearInterval(timer));
    retries.forEach(timer => clearTimeout(timer));
    retries.clear();
    await outgoingWork;
    await sock?.end(undefined);
  }

  return { start, stop };
}
