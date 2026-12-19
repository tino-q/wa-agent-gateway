/**
 * The `wa-agent-gateway` command: the binary's own commands (migrate, link,
 * start, demo) plus every command of the core's CLI (`runCli`). Everything it
 * depends on comes in through `MainIo`; `bin.ts` wires it to the process.
 */
import { format } from 'node:util';
import knex, { type Knex } from 'knex';
import { parseFlags, type Flags } from './args.ts';
import { createBot } from './bot.ts';
import { runCli, usage } from './cli.ts';
import { consoleNotifier, type CoreConfig } from './config.ts';
import { coreDb } from './db.ts';
import { CoreError } from './errors.ts';
import { seedDemo } from './demo.ts';
import {
  configFromEnv,
  EnvError,
  required,
  validateAccount,
  type DatabaseConnection,
  type EnvConfig
} from './env.ts';
import { migrate, MigrationError } from './migrate.ts';
import { linkInteractive } from './socket.ts';
import type { Transcribers } from './transcriber.ts';
import { whisperHttpTranscriber } from './whisper-http-transcriber.ts';

export const PROGRAM = 'wa-agent-gateway';

export interface MainIo {
  env: Readonly<Record<string, string | undefined>>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Resolves when the process is asked to stop (SIGINT/SIGTERM). Only `start` waits on it. */
  shutdownSignal: () => Promise<string>;
  /** Default: a `pg` knex for that connection. */
  openDb?: (connection: DatabaseConnection) => Knex;
  now?: () => Date;
}

export function help(): string {
  return `${PROGRAM}: keeps a searchable Postgres archive of your WhatsApp conversations and
gives AI agents a controlled way to read it and send replies.

Setup and service:
  migrate [--baseline]          create or upgrade the tables in WA_SCHEMA; --baseline adopts
                                existing tables that already have the expected shape
  link [--account A] [--phone N]
                                link a WhatsApp account, with the phone at hand: prints a QR,
                                or with --phone (full number) an 8-character code
  start [--account A]           run the bot for one account until SIGINT or SIGTERM
  demo seed [--account A]       load a made-up conversation to try the commands below without
                                linking anything (account "demo" by default)

${usage(PROGRAM)}

Environment:
  WA_DATABASE_URL       required: postgres://user:pass@host:5432/db, or a socket directory
                        with ?host=/dir; sslmode is the only other parameter accepted
  WA_SCHEMA             schema of the tables (default whatsapp)
  WA_ACCOUNT            default account; --account overrides it
  WA_AUTH_DIR           absolute path of that account's session folder, used as given
                        (link, start)
  WA_MEDIA_DIR          absolute path of the media root (every command but migrate and link)
  WA_SEARCH_CONFIG      Postgres text-search configuration (default simple)
  WA_SYNC_FULL_HISTORY  true to ask WhatsApp for the full history (default false)
  WA_WHISPER_URL        http(s) transcription server for slot A, without user:password
                        (optional; POST /v1/audio/transcriptions)
  WA_LOG_LEVEL          trace | debug | info | warn | error (default warn)`;
}

const OWN_FLAGS: Record<string, readonly string[]> = {
  migrate: ['baseline'],
  link: ['account', 'phone'],
  start: ['account'],
  demo: ['account']
};
const OWN_BOOLEAN_FLAGS: ReadonlySet<string> = new Set(['baseline']);
/**
 * The core's commands and boolean flags, which cli.ts keeps to itself: with
 * them the binary finds the command where `runCli` will, and refuses an
 * unknown one before reading the environment. main.test.ts holds them to
 * `runCli`.
 */
export const CORE_COMMANDS: ReadonlySet<string> = new Set([
  'status',
  'chats',
  'chat',
  'search',
  'list',
  'files',
  'get',
  'transcribe',
  'audio-backfill',
  'send',
  'send-status'
]);
export const CORE_BOOLEAN_FLAGS: ReadonlySet<string> = new Set(['json', 'verbose', 'force', 'new-chat', 'wait']);
/** What WhatsApp asks for a linking code: the full number, country code included. */
const FULL_PHONE = /^\+?\d{8,15}$/;

class UsageError extends Error {}

/** What the command line of one of the binary's own commands asks for, already checked. */
interface OwnUsage {
  account?: string;
  phone?: string;
  baseline: boolean;
}

function stringFlag(flags: Flags, name: string): string | undefined {
  const found = flags[name];
  if (found === true || found === '') {
    throw new UsageError(`--${name} needs a value`);
  }
  return found;
}

function accountFlag(flags: Flags): string | undefined {
  const found = stringFlag(flags, 'account');
  try {
    return found === undefined ? undefined : validateAccount(found, '--account');
  } catch (err) {
    throw err instanceof EnvError ? new UsageError(err.message) : err;
  }
}

/** Every check of the command line, so that none of them waits for the environment. */
function parseOwnUsage(command: string, rest: string[]): OwnUsage {
  const { args, flags } = parseFlags(rest, OWN_BOOLEAN_FLAGS);
  // From the raw arguments: assigning `--__proto__` to a plain object adds no key.
  const names = rest.filter(item => item.startsWith('--')).map(item => item.slice(2).split('=')[0]!);
  const unknown = names.find(name => !OWN_FLAGS[command]!.includes(name));
  if (unknown !== undefined) {
    throw new UsageError(`${command} does not take --${unknown}`);
  }
  const valued = Object.keys(flags).find(name => OWN_BOOLEAN_FLAGS.has(name) && flags[name] !== true);
  if (valued !== undefined) {
    throw new UsageError(`--${valued} takes no value`);
  }
  if (command === 'demo' && (args.length !== 1 || args[0] !== 'seed')) {
    throw new UsageError('usage: demo seed [--account A]');
  }
  if (command !== 'demo' && args.length > 0) {
    throw new UsageError(`${command} takes no arguments (got ${args.join(' ')})`);
  }
  const account = accountFlag(flags);
  const phone = stringFlag(flags, 'phone');
  if (phone !== undefined && !FULL_PHONE.test(phone)) {
    throw new UsageError('--phone must be the full number with country code: 8 to 15 digits, "+" optional');
  }
  return {
    ...(account === undefined ? {} : { account }),
    ...(phone === undefined ? {} : { phone }),
    baseline: flags['baseline'] === true
  };
}

function transcribersFrom(config: EnvConfig): (() => Transcribers) | undefined {
  const { whisperUrl } = config;
  if (whisperUrl === undefined) {
    return undefined;
  }
  const a = whisperHttpTranscriber({ url: whisperUrl });
  return () => ({ a });
}

/**
 * knex's default logger writes to stdout (`console.log`), which belongs to the
 * command's output. The commands that answer and exit silence it: whatever it
 * would report also reaches them as an exception.
 */
const quiet = (): void => undefined;

function defaultOpenDb(connection: DatabaseConnection, report: (message: unknown) => void = quiet): Knex {
  return knex({
    client: 'pg',
    connection,
    pool: { min: 0, max: 4 },
    log: { warn: report, error: report, deprecate: report, debug: quiet }
  });
}

/** Opens the database for one command and always closes it. */
async function withDb<T>(config: EnvConfig, io: MainIo, run: (db: Knex) => Promise<T>): Promise<T> {
  const db = (io.openDb ?? defaultOpenDb)(config.database);
  try {
    return await run(db);
  } finally {
    await db.destroy();
  }
}

async function cmdMigrate(config: EnvConfig, own: OwnUsage, io: MainIo): Promise<number> {
  const result = await withDb(config, io, db =>
    migrate(db, { schema: config.schema, search: { config: config.searchConfig }, baseline: own.baseline })
  );
  const done = [...result.applied.map(n => `applied ${n}`), ...result.baselined.map(n => `baselined ${n}`)];
  io.stdout(
    `schema ${result.schema}: ${done.length > 0 ? done.join(', ') : 'already up to date'} ` +
      `(search ${result.searchConfig}, trigram ${result.trigram.enabled ? 'on' : 'off'})\n`
  );
  return 0;
}

async function cmdLink(config: EnvConfig, own: OwnUsage): Promise<number> {
  // The session goes to WA_AUTH_DIR whatever the account: --account is only checked
  // (with the rest of the command line), so a unit or script can pass the same
  // flags to link and start.
  const authDir = required(config, 'authDir', 'link');
  const { phone } = own;
  await linkInteractive({
    authDir,
    ...(phone === undefined ? {} : { phone }),
    history: { syncFull: config.syncFullHistory }
  });
  return 0;
}

async function cmdStart(config: EnvConfig, own: OwnUsage, io: MainIo): Promise<number> {
  const account = own.account ?? config.account ?? required(config, 'account', 'start');
  const authDir = required(config, 'authDir', 'start');
  const mediaDir = required(config, 'mediaDir', 'start');
  // A long-running process with no output contract: knex's warnings (a lost
  // connection, say) go to stderr, where they are the only sign of trouble.
  // Every line prefixed: a warning may carry a stack trace.
  const reportToStderr = (message: unknown): void =>
    io.stderr(
      format(message)
        .split('\n')
        .map(line => `knex: ${line}\n`)
        .join('')
    );
  const db = (io.openDb ?? (connection => defaultOpenDb(connection, reportToStderr)))(config.database);
  const transcribers = transcribersFrom(config);
  const botConfig: CoreConfig = {
    db,
    schema: config.schema,
    account,
    authDir,
    mediaDir,
    search: { config: config.searchConfig },
    logLevel: config.logLevel,
    history: { syncFull: config.syncFullHistory },
    notifier: consoleNotifier(account),
    ...(transcribers === undefined ? {} : { transcribers })
  };
  const bot = createBot(botConfig);
  try {
    await bot.start();
    const signal = await io.shutdownSignal();
    io.stderr(`${signal}: stopping\n`);
    await bot.stop();
  } finally {
    await db.destroy();
  }
  return 0;
}

async function cmdDemo(config: EnvConfig, own: OwnUsage, io: MainIo): Promise<number> {
  const account = own.account ?? 'demo';
  const mediaDir = required(config, 'mediaDir', 'demo seed');
  const summary = await withDb(config, io, db =>
    seedDemo(coreDb(db, config.schema), { account, mediaDir, now: (io.now ?? (() => new Date()))() })
  );
  io.stdout(
    `demo account ${summary.account}: ${summary.chats} chats, ${summary.messages} messages, ` +
      `${summary.outbox} sends in the outbox, ${summary.files.length} files under ${mediaDir}\n` +
      `try: ${PROGRAM} chats --account ${summary.account}\n`
  );
  return 0;
}

async function delegate(config: EnvConfig, command: string, argv: string[], io: MainIo): Promise<number> {
  const mediaDir = required(config, 'mediaDir', command);
  const transcribers = transcribersFrom(config);
  return withDb(config, io, db =>
    runCli(argv, {
      ctx: coreDb(db, config.schema),
      program: PROGRAM,
      ...(config.account === undefined ? {} : { account: config.account }),
      mediaDir,
      search: { config: config.searchConfig },
      ...(transcribers === undefined ? {} : { transcribers }),
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
      now: io.now ?? (() => new Date()),
      stdout: io.stdout,
      stderr: io.stderr
    })
  );
}

/**
 * The same one-line document as the core's CLI (`jsonLine` in cli.ts, not
 * exported): nothing a line reader or a terminal could act on.
 */
function jsonLine(value: unknown): string {
  const text = JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
  return `${text}\n`;
}

const flagGiven = (args: string[], name: string): boolean => parseFlags(args, new Set([name])).flags[name] === true;

function checkCoreCommand(command: string): void {
  if (Object.hasOwn(OWN_FLAGS, command)) {
    throw new UsageError(`${command} must be the first argument`);
  }
  if (!CORE_COMMANDS.has(command)) {
    throw new UsageError(`unknown command: ${command}`);
  }
}

/** Control characters (C0, C1) and the line and paragraph separators. */
const LINE_BREAKING = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

function textOf(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  try {
    return String(err);
  } catch {
    // Object.create(null) has no toString: no message.
    return '';
  }
}

/** What an error says, on one line, or '' if it says nothing. */
function describeError(err: unknown): string {
  const clean = (text: string): string => text.replace(LINE_BREAKING, ' ').replace(/^\s+|\s+$/g, '');
  const code = (err as { code?: unknown } | null | undefined)?.code;
  const candidates = [
    () => clean(textOf(err)),
    // An AggregateError (connecting to a host with several addresses) carries
    // its messages in its errors.
    () => (err instanceof AggregateError ? err.errors.map(describeError).filter(text => text !== '').join('; ') : ''),
    () => (typeof code === 'string' ? clean(code) : '')
  ];
  for (const candidate of candidates) {
    const text = candidate();
    if (text !== '') {
      return text;
    }
  }
  return '';
}

/** One line, never empty. */
function internalMessage(err: unknown): string {
  return describeError(err) || 'unknown error';
}

/** Runs one command and returns the exit code: 0 done, 1 error, 2 usage error. */
export async function main(argv: string[], io: MainIo): Promise<number> {
  const [first, ...rest] = argv;
  const own = first !== undefined && Object.hasOwn(OWN_FLAGS, first);
  // The binary's own commands come first; a core command is wherever runCli finds it.
  const core = parseFlags(argv, CORE_BOOLEAN_FLAGS);
  const command = own ? first : core.args[0];
  // Before the environment: help never depends on it.
  if (command === undefined || command === 'help' || command === '-h' || flagGiven(argv, 'help')) {
    io.stdout(`${help()}\n`);
    return 0;
  }
  // As in runCli: any --json, even one given a value, asks for documents. The
  // binary's own commands refuse it as a usage error.
  const json = !own && core.flags['json'] !== undefined;
  try {
    // Usage before the environment: a mistyped command line is reported as such.
    if (!own) {
      checkCoreCommand(command);
      return await delegate(configFromEnv(io.env), command, argv, io);
    }
    const parsed = parseOwnUsage(command, rest);
    const config = configFromEnv(io.env);
    switch (command) {
      case 'migrate':
        return await cmdMigrate(config, parsed, io);
      case 'link':
        return await cmdLink(config, parsed);
      case 'start':
        return await cmdStart(config, parsed, io);
      default:
        return await cmdDemo(config, parsed, io);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr(
        json
          ? jsonLine({ error: { code: 'usage', message: err.message } })
          : `error: ${err.message}\n(run "${PROGRAM} help" for the commands)\n`
      );
      return 2;
    }
    if (err instanceof EnvError || err instanceof MigrationError) {
      io.stderr(json ? jsonLine({ error: { code: 'config', message: err.message } }) : `error: ${err.message}\n`);
      return 1;
    }
    // From link (link_timeout, link_closed) and start (search_config_mismatch):
    // the delegated commands handle their own.
    if (err instanceof CoreError) {
      io.stderr(`error: ${err.code}: ${err.message}\n`);
      return 1;
    }
    // As runCli reports any other failure: whatever the database said, on one line.
    if (command === 'migrate') {
      io.stderr(`error: internal: ${internalMessage(err)}\n`);
      return 1;
    }
    throw err;
  }
}
