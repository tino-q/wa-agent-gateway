/**
 * Core errors that may reach a person (through a host's CLI) or be stored in
 * the database. They carry a stable `code` and the loose data to build the
 * message: the text each user sees is up to the host. `message` is a ready
 * English text for whoever uses the core without translating anything.
 */
import type { ChatSummary } from './queries.ts';

export type CoreErrorCode =
  // Queueing a send.
  | 'invalid_account'
  | 'invalid_request_id'
  | 'phone_or_group'
  | 'invalid_phone'
  | 'invalid_group'
  | 'new_chat_group'
  | 'invalid_text'
  | 'chat_not_found'
  | 'request_id_conflict'
  // Dispatching a send (stored in `wa_outbox.error`).
  | 'attachment_outside_media'
  | 'attachment_missing'
  | 'attachment_not_file'
  | 'send_no_message'
  | 'archive_rejected'
  | 'archive_failed'
  // Startup: a send cut short by a previous process (stored in `wa_outbox.error`).
  | 'interrupted'
  // Transcription and media (stored in `transcription_x_error` and `media_error`).
  | 'empty_transcript'
  | 'media_attempts_exhausted'
  // Startup and linking.
  | 'search_config_mismatch'
  | 'link_timeout'
  | 'link_closed'
  // Reading arguments and looking up a chat.
  | 'invalid_since'
  | 'no_chat_match'
  | 'ambiguous_chat'
  // Preparing an audio for an on-demand transcription.
  | 'media_gone'
  | 'media_wait_timeout'
  | 'audio_missing'
  | 'audio_sha_mismatch';

/**
 * The ones that say for sure a send did not go out: they failed before touching
 * the network. The dispatcher marks them `failed`, not `uncertain`.
 */
const NOT_SENT: ReadonlySet<CoreErrorCode> = new Set([
  'attachment_outside_media',
  'attachment_missing',
  'attachment_not_file'
]);

/** Loose data to build the message; `matches` carries the candidate chats when
 *  a lookup is ambiguous. */
export type CoreErrorDetails = Record<string, string | number | null | readonly ChatSummary[]>;

export class CoreError extends Error {
  readonly code: CoreErrorCode;
  readonly details: CoreErrorDetails;

  constructor(code: CoreErrorCode, message: string, details: CoreErrorDetails = {}) {
    super(message);
    this.name = 'CoreError';
    this.code = code;
    this.details = details;
  }

  /** What is stored in the database: `code` alone, or `code: detail` if there is a detail. */
  get stored(): string {
    const detail = this.details['detail'];
    return typeof detail === 'string' || typeof detail === 'number' ? `${this.code}: ${detail}` : this.code;
  }
}

export function isNotSent(err: unknown): boolean {
  return err instanceof CoreError && NOT_SENT.has(err.code);
}

/** An error's text as stored: the code for core errors, the raw message for
 *  any other (transport, database, provider). */
export function storedErrorText(err: unknown): string {
  if (err instanceof CoreError) {
    return err.stored;
  }
  return err instanceof Error ? err.message : String(err);
}
