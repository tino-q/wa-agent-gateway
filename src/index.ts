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
  chatMessages,
  searchMessages,
  messagesSince,
  listFiles,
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

// Sending.
export {
  enqueueSend,
  outgoingStatus,
  waitForOutcome,
  type BeforeDispatch,
  type Outgoing,
  type SendContext,
  type SendRequest
} from './outbox.ts';

// Media and audio.
export { DEFAULT_MEDIA_NAMES, type MediaNames } from './media.ts';
export { requeueMedia } from './store.ts';
export { audioBackfill, type BackfillDeps, type BackfillProgress, type BackfillSummary } from './audio-backfill.ts';
export {
  transcribeOnDemand,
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

// The command line, to embed it.
export { runCli, usage, type CliDeps } from './cli.ts';

// Demo data.
export { seedDemo, type DemoOptions, type DemoSummary } from './demo.ts';
