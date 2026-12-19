/**
 * Core configuration. The core reads neither the environment nor the home
 * directory: everything that depends on where it runs (database, folders,
 * account) comes in here, built by the host.
 */
import type { Knex } from 'knex';
import type { LogLevel } from './socket.ts';
import type { BeforeDispatch } from './outbox.ts';
import type { Transcribers } from './transcriber.ts';
import type { MediaNames } from './media.ts';

/**
 * Notices someone has to read. Each has a stable `code` and its loose data in
 * `details`, from which the host builds its own text. `message` is a ready
 * English text for whoever does not translate anything (`consoleNotifier`).
 */
export type NoticeCode =
  /** WhatsApp unlinked the account: it has to be linked again. */
  | 'logged_out'
  /** Still disconnected after several retries. `details.statusCode`. */
  | 'disconnected_long'
  /** A transcription model was paused (e.g. out of credit). `details.slot`. */
  | 'transcriber_paused'
  /** A model ran out of attempts on an audio. `details`: see `Exhausted`. */
  | 'transcription_exhausted';

export interface Notice {
  code: NoticeCode;
  message: string;
  details: Record<string, string | number | null>;
}

export type Notifier = (notice: Notice) => void;

/** Default: to the console, prefixed with the account. */
export function consoleNotifier(account: string): Notifier {
  return notice => console.log(`[${account}] ${notice.message}`);
}

/**
 * Where a bot line goes. `source` says which part wrote it: `undefined` for
 * the bot itself (connection, rounds), `media` for the download queue and
 * `transcription` for the transcription worker.
 */
export type BotLog = (message: string, source?: 'media' | 'transcription') => void;

/** Default: to the console, prefixed with the account. */
export function consoleLog(account: string): BotLog {
  return message => console.log(`[${account}] ${message}`);
}

/** Waiting for something the bot does (a download, a send) by polling the database. */
export interface Polling {
  sleep: (ms: number) => Promise<void>;
  /** Default 2 s. */
  intervalMs?: number;
  /** How many polls before giving up; the default depends on what is awaited. */
  attempts?: number;
}

export interface CoreConfig {
  db: Knex;
  /** Schema of the core tables (`wa_chats`, `wa_messages`, `wa_events`,
   *  `wa_outbox`). Required: the core assumes none. */
  schema: string;
  /** WhatsApp account. Internally (code and column) it is still called `slug`. */
  account: string;
  /** Session state of the account. These are credentials: the directory is set to 700. */
  authDir: string;
  /** Root of the media on disk; the database stores paths relative to it. */
  mediaDir: string;
  /** Names for a file without an id or a name. Default `{ noId: 'no-id', file: 'file' }`. */
  mediaNames?: MediaNames;
  /** Postgres text search configuration (`regconfig`) for `searchMessages`.
   *  It must match the one `wa_messages.search` is built from: `start()`
   *  checks it. Default `simple`. */
  search?: { config: string };
  /** Baileys logger level. Default `warn`. */
  logLevel?: LogLevel;
  /** `syncFull`: ask for the full history when linking and connecting. Default `false`. */
  history?: { syncFull: boolean };
  /** Default: `consoleNotifier(account)`. */
  notifier?: Notifier;
  /** Default: `consoleLog(account)`. */
  log?: BotLog;
  /** Called on every round of the audio queue, not once: a key that is added
   *  or rotated is picked up without restarting the bot. Without it (or with
   *  an empty slot) the audios of that slot stay untranscribed. */
  transcribers?: () => Transcribers;
  /** First step of every send, inside its transaction (see `BeforeDispatch`). */
  beforeDispatch?: BeforeDispatch;
}
