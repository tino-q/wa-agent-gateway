// Public surface of the package. Everything else under src/ is internal.

// The bot and linking.
export { createBot, type Bot } from './bot.ts';
export { linkInteractive, type LinkOptions, type LinkPrompts } from './socket.ts';
export {
  consoleLog,
  consoleNotifier,
  type BotLog,
  type CoreConfig,
  type CoreConfig as Config,
  type Notice,
  type NoticeCode,
  type Notifier,
  type Polling
} from './config.ts';
export type { LogLevel } from './socket.ts';

// Database and migrations.
export { parseDatabaseUrl, EnvError, type DatabaseConnection } from './env.ts';
export { coreDb, table, type CoreDb } from './db.ts';
export {
  migrate,
  MigrationError,
  MIGRATIONS_TABLE,
  MIGRATIONS_LOCK_TABLE,
  SETTINGS_TABLE,
  DEFAULT_SEARCH_CONFIG,
  type MigrateOptions,
  type MigrateResult
} from './migrate.ts';
export type { SchemaExtras, TableItem } from './schema/compare.ts';

// Reading.
export {
  listChats,
  findChats,
  resolveChat,
  chatMessages,
  searchMessages,
  messagesSince,
  listFiles,
  isFileType,
  findMessage,
  lastMessageAt,
  audioTarget,
  statusReport,
  type ChatSummary,
  type ChatCoverage,
  type FileFilters,
  type FileType,
  type MessageView,
  type MessageWithTranscriptions,
  type SearchFilters,
  type StatusOptions,
  type StatusReport,
  type StoredTranscription,
  type SyncCounter
} from './queries.ts';
export { isGroupJid, jidPhone } from './mapping.ts';

// Sending.
export {
  enqueueSend,
  enqueueText,
  outgoingStatus,
  waitForOutcome,
  MIN_SEND_GAP_MS,
  type BeforeDispatch,
  type EnqueueInput,
  type Outgoing,
  type OutgoingFile,
  type SendContext,
  type SendRequest
} from './outbox.ts';

// Media and audio.
export { DEFAULT_MEDIA_NAMES, type MediaNames } from './media.ts';
export { requeueMedia } from './store.ts';
export { audioBackfill, type BackfillDeps, type BackfillProgress, type BackfillSummary } from './audio-backfill.ts';
export {
  transcribeOnDemand,
  unavailableReason,
  TRANSCRIPTION_MAX_ATTEMPTS,
  type Exhausted,
  type JobOutcome,
  type OnDemandDeps,
  type OnDemandResult,
  type Slot,
  type SlotOutcome,
  type StoredTranscriptions,
  type TranscriptionDeps
} from './transcription.ts';
export {
  PermanentTranscriptionError,
  TranscriberPausedError,
  type RunContext,
  type Transcriber,
  type Transcribers,
  type Transcript
} from './transcriber.ts';
export { whisperHttpTranscriber, WhisperHttpError, type WhisperHttpOptions } from './whisper-http-transcriber.ts';

// Errors.
export { CoreError, type CoreErrorCode, type CoreErrorDetails } from './errors.ts';

// The command line: to embed it, or to build another one that reads arguments the same way.
export { runCli, usage, type CliDeps } from './cli.ts';
export { parseFlags, parseSince, type Flags } from './args.ts';

// Writing the archive directly: for an importer of messages that did not arrive
// through the bot, and for a host that logs its own events.
export { mapMessage, type MapContext, type Mapped, type MessageRow, type SkipReason } from './mapping.ts';
export {
  upsertChat,
  insertMessage,
  markEdited,
  markRevoked,
  logEvent,
  type ChatUpsert,
  type EventType,
  type MessageKey,
  type WaEvent
} from './store.ts';

// Demo data.
export { seedDemo, type DemoOptions, type DemoSummary } from './demo.ts';
