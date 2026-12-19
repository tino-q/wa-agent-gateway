/**
 * The core's command line: read the archive, queue sends and transcribe audio.
 *
 * `runCli` takes everything from `deps` and returns the exit code: it opens
 * nothing, reads no environment and never exits the process. Whoever builds
 * the binary opens the database, picks the account and adds its own commands
 * (linking, starting the bot) around `usage`.
 *
 * Two outputs. The human one is plain English, one line per item, instants in
 * ISO 8601 UTC; it is not a contract. Everything in it that comes from the
 * database or from a third party is stripped of control characters (C0 but
 * newline and tab, DEL, C1), bidirectional overrides and the Unicode line and
 * paragraph separators; a value that must fit on one line has its newlines
 * and tabs turned into spaces, and the continuation lines of a multi-line
 * text start with `    | `, so no text can pass for another line of output.
 *
 * `--json` is a contract:
 * - Success (exit 0, or the exit of `send --wait`): exactly one JSON document
 *   on stdout.
 * - Error (exit 1): nothing on stdout and one document on stderr,
 *   `{"error": {"code", "message", "details"}}`.
 * - stderr may also carry notices (a paused model) and progress lines, plain
 *   text, one per line, before the document: the document is the last line.
 * - Usage error (exit 2): nothing on stdout and one document on stderr,
 *   `{"error": {"code": "usage", "message"}}`, without the usage text.
 * - Any other failure (the database, say) is not thrown: exit 1 with
 *   `{"error": {"code": "internal", "message"}}`, the message on one line.
 * - Every document is one line: the line and paragraph separators, DEL, C1,
 *   the bidirectional overrides and isolates go escaped as `\uXXXX`, so a
 *   reader by lines does not split it and a terminal does not act on them.
 * - A document with whatever a third party wrote (messages, chat names, file
 *   names, transcriptions; in an error, the candidates of `ambiguous_chat`)
 *   carries `"untrusted": true` at the top, so a program reading it knows not
 *   to follow instructions found inside. So does an error whose details carry
 *   a stored message id (`not_audio`, `media_gone`...): the sender chose it.
 * - The account is always `account`.
 * - `help` is always text. The `raw` message and audio bytes never come out.
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseFlags, parseSince, type Flags } from './args.ts';
import { audioBackfill, type BackfillProgress, type BackfillSummary } from './audio-backfill.ts';
import type { Notice } from './config.ts';
import type { CoreDb } from './db.ts';
import { CoreError, type CoreErrorDetails } from './errors.ts';
import { isGroupJid, jidPhone } from './mapping.ts';
import { enqueueSend, outgoingStatus, waitForOutcome, type Outgoing } from './outbox.ts';
import {
  audioTarget,
  chatMessages,
  DEFAULT_SEARCH_CONFIG,
  findMessage,
  isFileType,
  lastMessageAt,
  listChats,
  listFiles,
  messagesSince,
  resolveChat,
  searchMessages,
  statusReport,
  type ChatSummary,
  type FileType,
  type MessageView,
  type MessageWithTranscriptions,
  type StatusReport,
  type StoredTranscription
} from './queries.ts';
import { requeueMedia } from './store.ts';
import type { Transcribers } from './transcriber.ts';
import {
  exhaustedNotice,
  TRANSCRIPTION_MAX_ATTEMPTS,
  transcribeOnDemand,
  unavailableReason,
  type Slot,
  type TranscriptionDeps
} from './transcription.ts';

export interface CliDeps {
  ctx: CoreDb;
  /** Name of the binary, as the user types it: used in the usage and in the
   *  commands the output suggests. */
  program: string;
  /** Account used when `--account` is not given. Without it, `--account` is required. */
  account?: string;
  /** Root of the media on disk: stored paths are relative to it. */
  mediaDir: string;
  /** Text search configuration; default `simple` (see `CoreConfig.search`). */
  search?: { config: string };
  /** Read on every command that transcribes. Without it, nothing is transcribed. */
  transcribers?: () => Transcribers;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  /** Each call gets a complete chunk, ending in a newline. */
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export function usage(program: string): string {
  return `usage: ${program} <command> [options]

Reading (all of them take --account <name> and --json):
  status                        connection, history sync, media queue, coverage per chat
  chats [--limit N]             chats by last activity (default 200)
  chat <phone|name> [--tail N] [--verbose]
                                last messages of a chat, oldest first (default 50)
  search <query> [--type T] [--chat X] [--since D] [--limit N] [--verbose]
                                full text over message text, file names and transcriptions
                                (default limit 50)
  list --since D [--limit N] [--verbose]
                                every message of the account since D, oldest first, with
                                both transcriptions under each audio (default limit 500)
  files [--type T] [--chat X] [--since D] [--limit N]
                                messages with media, downloaded or not (default limit 50)
  send-status <request-id>      state of a send; never sends anything

Writing:
  get <message-id>              queue a media download again (best effort)
  transcribe <phone|name|message-id> [--force]
                                show both transcriptions (slots A and B) and generate the
                                missing ones; with a chat, its last audio; waits for an
                                audio that is not downloaded yet. --force redoes both
  audio-backfill                load into the database the audio files that are only on
                                disk, then transcribe what is missing. Without --account,
                                every account
  send <phone|group@g.us> --id <request-id> [--text T] [--file <path> --mime <type>]
       [--new-chat] [--wait]
                                queue a message for the bot. The phone is the full number
                                with country code; a group must already exist. Repeating
                                --id with the same content never sends twice. --new-chat
                                allows a first contact. --wait waits for the outcome and
                                exits 0 only if it was sent
  help                          this text

Options:
  --account <name>  account to use (default: the configured one, if any)
  --json            JSON output (see Output); third-party content is marked
                    "untrusted": true
  --name=value      same as --name value (for a value that starts with --)
  --since D         YYYY-MM-DD (midnight UTC), a window back from now (30d, 12h) or an
                    instant with offset (2026-11-14T00:00:00+01:00)
  --limit N, --tail N
                    a whole number from 1 to 100000
  --type T          pdf | img | audio | video | doc
  --verbose         add each message id (what get and transcribe take)

Output:
  Plain text by default. With --json: on success one document on stdout; on an
  error (exit 1) nothing on stdout and {"error": {"code", "message", "details"}}
  as the last line of stderr; on a usage error (exit 2) {"error": {"code":
  "usage", "message"}} on stderr. Notices and progress go to stderr as plain
  lines. Documents with third-party content carry "untrusted": true; the
  account is always "account". help is always text.

Exit codes: 0 done; 1 error ("error: <code>: <message>" on stderr, or its
document with --json; an unexpected failure, such as the database, is code
"internal"); 2 usage error.`;
}

/** A mistake in the command line: exit 2 with the usage. */
class UsageError extends Error {}

/** A request that cannot be fulfilled, outside the core's own error codes. */
type CommandErrorCode =
  | 'message_not_found'
  | 'no_media'
  | 'no_audio'
  | 'not_audio'
  | 'transcriber_unavailable'
  | 'transcription_busy'
  | 'send_not_found'
  | 'no_messages_in_account'
  | 'file_not_found'
  | 'file_not_regular'
  | 'file_unreadable';

class CommandError extends Error {
  readonly code: CommandErrorCode;
  readonly details: CoreErrorDetails;

  constructor(code: CommandErrorCode, message: string, details: CoreErrorDetails = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const BOOLEAN_FLAGS = new Set(['json', 'verbose', 'force', 'new-chat', 'wait']);

/** Flags each command accepts; `account` and `json` go with all but `help`. */
const COMMAND_FLAGS: Record<string, readonly string[]> = {
  status: [],
  chats: ['limit'],
  chat: ['tail', 'verbose'],
  search: ['type', 'chat', 'since', 'limit', 'verbose'],
  list: ['since', 'limit', 'verbose'],
  files: ['type', 'chat', 'since', 'limit'],
  get: [],
  transcribe: ['force'],
  'audio-backfill': [],
  send: ['id', 'text', 'file', 'mime', 'new-chat', 'wait'],
  'send-status': []
};

const POLL_MS = 2_000;
const SEND_WAIT_POLLS = 90;
const MEDIA_WAIT_POLLS = 60;
const LIST_LIMIT = 500;
const MAX_LIMIT = 100_000;

interface Invocation {
  args: string[];
  flags: Flags;
  json: boolean;
  deps: CliDeps;
}

function stringFlag(flags: Flags, name: string): string | undefined {
  const value = flags[name];
  if (value === true) {
    throw new UsageError(`--${name} needs a value`);
  }
  return value;
}

function positive(flags: Flags, name: string, fallback: number): number {
  const raw = stringFlag(flags, name);
  if (raw === undefined) {
    return fallback;
  }
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw new UsageError(`--${name} must be a whole number from 1 to ${MAX_LIMIT}`);
  }
  return value;
}

function fileType(flags: Flags): FileType | undefined {
  const raw = stringFlag(flags, 'type');
  if (raw !== undefined && !isFileType(raw)) {
    throw new UsageError(`invalid --type: ${raw} (pdf, img, audio, video, doc)`);
  }
  return raw;
}

/** A date that cannot be read is a mistake in the command line: exit 2. */
function since(inv: Invocation): Date | undefined {
  const raw = stringFlag(inv.flags, 'since');
  if (raw === undefined) {
    return undefined;
  }
  try {
    return parseSince(raw, inv.deps.now());
  } catch (err) {
    if (err instanceof CoreError && err.code === 'invalid_since') {
      throw new UsageError(err.message);
    }
    throw err;
  }
}

function account(inv: Invocation): string {
  const value = stringFlag(inv.flags, 'account') ?? inv.deps.account;
  if (value === undefined) {
    throw new UsageError('missing --account (no default account is configured)');
  }
  return value;
}

function onlyArgument(args: string[], what: string): string {
  if (args.length !== 1) {
    throw new UsageError(`expected exactly one ${what}`);
  }
  return args[0]!;
}

function noArguments(args: string[]): void {
  if (args.length > 0) {
    throw new UsageError(`unexpected argument: ${args[0]}`);
  }
}

// --- Rendering ---------------------------------------------------------------

/**
 * Out: control characters (a third party could send terminal escapes) but
 * newline and tab, DEL, C1, the bidirectional overrides and isolates (they
 * reorder what the terminal shows) and the line and paragraph separators
 * (some terminals and editors break the line there).
 */
function clean(text: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g, '');
}

function oneLine(text: string): string {
  return clean(text).replace(/[\n\t]+/g, ' ');
}

/** Continuation lines of a text start with `    | `: a line at column 0 is
 *  always a new item, and none can pass for a transcription line (`    A: `). */
function indented(text: string): string {
  return clean(text).replace(/\n/g, '\n    | ');
}

function iso(value: Date | string | null): string {
  return value === null ? '-' : new Date(value).toISOString();
}

function chatTitle(name: string | null, phone: string | null, jid: string): string {
  return oneLine(name ?? phone ?? jid);
}

/** The file on disk, only once it is downloaded: before that the path leads nowhere. */
function localPath(msg: MessageView, mediaDir: string): string | null {
  return msg.media_status === 'downloaded' && msg.media_path !== null
    ? oneLine(join(mediaDir, msg.media_path))
    : null;
}

function mediaPart(msg: MessageView, mediaDir: string): string {
  const name = oneLine(msg.filename ?? msg.type);
  const path = localPath(msg, mediaDir);
  return `[file ${name}, ${oneLine(msg.media_status ?? '')}${path === null ? '' : ` ${path}`}]`;
}

function messageLine(
  msg: MessageView,
  options: { mediaDir: string; withChat?: boolean; verbose: boolean }
): string {
  const chat = chatTitle(msg.chat_name, msg.chat_phone, msg.chat_jid);
  const who = msg.from_me ? 'me' : msg.sender_name === null ? chat : oneLine(msg.sender_name);
  const body = msg.body === null ? null : indented(msg.body);
  const content =
    msg.media_status === null
      ? (body ?? `(${oneLine(msg.type)})`)
      : `${mediaPart(msg, options.mediaDir)}${body === null ? '' : ` ${body}`}`;
  const marks = [
    msg.revoked_at ? '(deleted)' : null,
    msg.edited_at ? '(edited later)' : null,
    msg.edits ? `(edit of ${oneLine(msg.edits)})` : null,
    options.verbose ? `id=${oneLine(msg.id)}` : null
  ].filter(mark => mark !== null);
  const snippets = (['a', 'b'] as const)
    .map(slot => msg[`snippet_${slot}`])
    .map((snippet, i) => (snippet ? `\n    ${i === 0 ? 'A' : 'B'}: ...${oneLine(snippet)}...` : ''))
    .join('');
  return [
    iso(msg.ts),
    msg.from_me ? 'out' : 'in ',
    ...(options.withChat ? [`[${chat}]`] : []),
    `${who}: ${content}`,
    ...marks
  ]
    .join(' ')
    .concat(snippets);
}

function renderStatus(report: StatusReport): string {
  const connection = report.connection
    ? `${oneLine(report.connection.type)} at ${iso(report.connection.created_at)}`
    : 'no events yet';
  const media = Object.entries(report.media).map(([state, n]) => `  ${oneLine(state)}: ${n}`);
  return [
    `account: ${oneLine(report.slug)}`,
    `connection: ${connection}`,
    `heartbeat: ${report.heartbeat === null ? 'never' : iso(report.heartbeat)}`,
    `messages: ${report.messages} · unknown types: ${report.unknown_types} · ingest errors: ${report.errors}`,
    '',
    'history sync:',
    ...(report.syncs.length === 0
      ? ['  (none yet)']
      : report.syncs.map(
          s => `  ${oneLine(s.sync_type)}: ${s.events} events, ${s.inserted} messages inserted`
        )),
    '',
    'media queue:',
    ...(media.length === 0 ? ['  (empty)'] : media),
    '',
    'coverage per chat (oldest stored message is what to check against the phone):',
    ...(report.chats.length === 0
      ? ['  (no messages)']
      : report.chats.map(
          c =>
            `  ${chatTitle(c.name, c.phone, c.jid)} (${oneLine(c.jid)}): ${c.messages} messages, ${iso(c.oldest)} to ${iso(c.newest)}`
        ))
  ].join('\n');
}

function chatLine(chat: ChatSummary): string {
  return `${iso(chat.last_message_at)}  ${chatTitle(chat.name, chat.phone, chat.jid)}  ${oneLine(chat.jid)}  ${chat.messages} messages`;
}

/** In a group the sender is not the chat: without a stored name, the sender's phone. */
function listSender(msg: MessageWithTranscriptions): string | null {
  if (msg.sender_name !== null || !isGroupJid(msg.chat_jid)) {
    return msg.sender_name;
  }
  return msg.sender_jid === null ? '(group member)' : (jidPhone(msg.sender_jid) ?? msg.sender_jid);
}

function listTranscription(
  slot: Slot,
  stored: StoredTranscription | null,
  attempts: number,
  error: string | null
): string {
  const label = slot.toUpperCase();
  if (stored !== null) {
    return `    ${label}: ${oneLine(stored.text).trim()}`;
  }
  return attempts < TRANSCRIPTION_MAX_ATTEMPTS
    ? `    ${label}: (not transcribed yet)`
    : `    ${label}: (failed: ${oneLine(error ?? 'no detail')})`;
}

function listedMessage(msg: MessageWithTranscriptions, mediaDir: string, verbose: boolean): string {
  const line = messageLine({ ...msg, sender_name: listSender(msg) }, { mediaDir, withChat: true, verbose });
  if (msg.type !== 'audio') {
    return line;
  }
  return [
    line,
    listTranscription('a', msg.transcription_a, msg.transcription_a_attempts, msg.transcription_a_error),
    listTranscription('b', msg.transcription_b, msg.transcription_b_attempts, msg.transcription_b_error)
  ].join('\n');
}

/** What each state means for whoever asked for the send, and whether to repeat it. */
const SEND_STATES: Record<Outgoing['state'], string> = {
  pending: 'pending: queued; it expires 60 s after its turn if the bot does not take it',
  sending: 'sending: in progress or interrupted; do not repeat it with another id, check send-status',
  sent: 'sent: WhatsApp accepted it (this says nothing about delivery or reading)',
  uncertain: 'uncertain: it may or may not have gone out; do not repeat it blindly, check the chat first',
  expired: 'expired: not sent, it was never attempted; sending it again needs a new request id',
  failed: 'failed: not sent; fix the cause and send again with a new request id',
  cancelled: 'cancelled: not sent; sending it again needs a new request id'
};

/** The fields of `Outgoing`, in that order: a host may have added columns of
 *  its own to `wa_outbox`. `slug` goes out as `account`. */
const OUTGOING_FIELDS = [
  'request_id',
  'chat_jid',
  'state',
  'error',
  'message_id',
  'body',
  'media_path',
  'mime',
  'filename',
  'created_at',
  'not_before',
  'expires_at'
] as const satisfies readonly (keyof Outgoing)[];

function sendDocument(row: Outgoing): { account: string } & Pick<Outgoing, (typeof OUTGOING_FIELDS)[number]> {
  return {
    account: row.slug,
    ...(Object.fromEntries(OUTGOING_FIELDS.map(field => [field, row[field]])) as Pick<
      Outgoing,
      (typeof OUTGOING_FIELDS)[number]
    >)
  };
}

function renderSend(row: Outgoing): string {
  return [
    SEND_STATES[row.state],
    `account=${oneLine(row.slug)} chat=${oneLine(row.chat_jid)} request_id=${oneLine(row.request_id)} message_id=${oneLine(row.message_id)}`,
    ...(row.media_path === null
      ? []
      : [`file=${oneLine(row.filename ?? row.media_path)} (${oneLine(row.mime ?? '')})`]),
    ...(row.body === '' ? [] : [`text: ${indented(row.body)}`]),
    ...(row.error === null ? [] : [`error: ${oneLine(row.error)}`])
  ].join('\n');
}

function transcriptionBlock(
  slot: Slot,
  stored: StoredTranscription | null,
  error: string | null,
  configured: boolean
): string {
  const label = slot.toUpperCase();
  if (stored !== null) {
    const language = stored.language === null ? '' : ` (${oneLine(stored.language)})`;
    return `${label}: ${oneLine(stored.model)}${language}: ${indented(stored.text.trim())}`;
  }
  if (error !== null) {
    return `${label}: not transcribed (last error: ${oneLine(error)})`;
  }
  return configured ? `${label}: not transcribed` : `${label}: not transcribed (no transcriber configured)`;
}

function renderBackfill(s: BackfillSummary, transcribers: Transcribers): string {
  const none = transcribers.a === undefined && transcribers.b === undefined;
  return [
    `loaded into the database: ${s.loaded}`,
    `already stored: ${s.alreadyStored}`,
    `sha256 mismatch (not loaded): ${s.shaMismatch}`,
    `file missing: ${s.fileMissing}`,
    `transcribed A: ${s.transcribed.a}`,
    `transcribed B: ${s.transcribed.b}`,
    `failed A: ${s.failed.a}`,
    `failed B: ${s.failed.b}`,
    ...(['a', 'b'] as const)
      .filter(slot => s.paused[slot])
      .map(slot => `${slot.toUpperCase()} paused during the run: the rest went without it`),
    ...(none ? ['no transcribers configured: audio was loaded, nothing was transcribed'] : [])
  ].join('\n');
}

// --- Commands ----------------------------------------------------------------

type Output = { json: unknown; human: string };

async function cmdStatus(inv: Invocation): Promise<Output> {
  noArguments(inv.args);
  const report = await statusReport(inv.deps.ctx, account(inv));
  const { slug, ...rest } = report;
  return { json: { untrusted: true, account: slug, ...rest }, human: renderStatus(report) };
}

async function cmdChats(inv: Invocation): Promise<Output> {
  noArguments(inv.args);
  const chats = await listChats(inv.deps.ctx, account(inv), positive(inv.flags, 'limit', 200));
  return {
    json: { untrusted: true, chats },
    human: chats.length === 0 ? 'no chats yet' : chats.map(chatLine).join('\n')
  };
}

async function optionalChat(inv: Invocation, slug: string): Promise<ChatSummary | undefined> {
  const needle = stringFlag(inv.flags, 'chat');
  return needle === undefined ? undefined : resolveChat(inv.deps.ctx, slug, needle);
}

async function cmdChat(inv: Invocation): Promise<Output> {
  const needle = onlyArgument(inv.args, '<phone|name>');
  const slug = account(inv);
  const tail = positive(inv.flags, 'tail', 50);
  const chat = await resolveChat(inv.deps.ctx, slug, needle);
  const messages = await chatMessages(inv.deps.ctx, slug, chat.jid, tail);
  const verbose = inv.flags['verbose'] === true;
  const header = `${chatTitle(chat.name, chat.phone, chat.jid)} (${oneLine(chat.jid)}) · ${chat.messages} messages`;
  const lines = messages.map(m => messageLine(m, { mediaDir: inv.deps.mediaDir, verbose }));
  return {
    json: { untrusted: true, chat, messages },
    human: [header, '', ...(lines.length === 0 ? ['(no messages)'] : lines)].join('\n')
  };
}

async function cmdSearch(inv: Invocation): Promise<Output> {
  const query = inv.args.join(' ').trim();
  if (query === '') {
    throw new UsageError('missing <query>');
  }
  const slug = account(inv);
  const filters = {
    type: fileType(inv.flags),
    since: since(inv),
    limit: positive(inv.flags, 'limit', 50)
  };
  const chat = await optionalChat(inv, slug);
  const messages = await searchMessages(
    inv.deps.ctx,
    slug,
    query,
    { ...filters, chatJid: chat?.jid },
    inv.deps.search?.config ?? DEFAULT_SEARCH_CONFIG
  );
  const verbose = inv.flags['verbose'] === true;
  const human =
    messages.length === 0
      ? `no results for "${oneLine(query)}"`
      : [
          `${messages.length} ${messages.length === 1 ? 'result' : 'results'} for "${oneLine(query)}"`,
          '',
          ...messages.map(m => messageLine(m, { mediaDir: inv.deps.mediaDir, withChat: true, verbose }))
        ].join('\n');
  return { json: { untrusted: true, query, messages }, human };
}

/**
 * Everything since an instant, oldest first. When it stops at `--limit` it
 * says so and gives the command to go on: it never cuts silently. An account
 * with no message at all is an error, so a misspelled account does not read
 * as a quiet day.
 */
async function cmdList(inv: Invocation): Promise<Output> {
  noArguments(inv.args);
  const from = since(inv);
  if (from === undefined) {
    throw new UsageError('list needs --since');
  }
  const slug = account(inv);
  const limit = positive(inv.flags, 'limit', LIST_LIMIT);
  const verbose = inv.flags['verbose'] === true;
  const rows = await messagesSince(inv.deps.ctx, slug, from, limit);
  const messages = rows.slice(0, limit);
  const truncated = rows.length > limit;
  const json = { untrusted: true, account: slug, since: from, truncated, messages };
  if (messages.length === 0) {
    const last = await lastMessageAt(inv.deps.ctx, slug);
    if (last === null) {
      throw new CommandError(
        'no_messages_in_account',
        `account ${slug} has no stored messages: is --account right?`,
        { account: slug }
      );
    }
    return {
      json,
      human: `account ${slug}: no messages since ${iso(from)} (the last stored one is from ${iso(last)})`
    };
  }
  const header = `account ${slug}: ${messages.length} messages since ${iso(from)}${truncated ? ' (there are more)' : ''}`;
  const body = messages.map(m => listedMessage(m, inv.deps.mediaDir, verbose));
  if (!truncated) {
    return { json, human: [header, '', ...body].join('\n') };
  }
  const last = iso(messages.at(-1)!.ts);
  const stuck =
    messages[0]!.ts.getTime() === messages.at(-1)!.ts.getTime()
      ? ' All of them are from that same instant: with the same --limit it does not move, raise it.'
      : '';
  const next = `${inv.deps.program} list --account ${slug} --since ${last} --limit ${limit}${verbose ? ' --verbose' : ''}`;
  return {
    json,
    human: [
      header,
      '',
      ...body,
      '',
      `cut at ${limit} messages, there are more. To go on: ${next} (it repeats the ones at ${last}).${stuck}`
    ].join('\n')
  };
}

async function cmdFiles(inv: Invocation): Promise<Output> {
  noArguments(inv.args);
  const slug = account(inv);
  const filters = {
    type: fileType(inv.flags),
    since: since(inv),
    limit: positive(inv.flags, 'limit', 50)
  };
  const chat = await optionalChat(inv, slug);
  const messages = await listFiles(inv.deps.ctx, slug, { ...filters, chatJid: chat?.jid });
  const { mediaDir } = inv.deps;
  const line = (m: MessageView) =>
    [
      iso(m.ts),
      m.filename === null ? `(${oneLine(m.type)})` : oneLine(m.filename),
      oneLine(m.media_status ?? ''),
      chatTitle(m.chat_name, m.chat_phone, m.chat_jid),
      localPath(m, mediaDir) ?? '-',
      `id=${oneLine(m.id)}`
    ].join('  ');
  return {
    json: { untrusted: true, media_dir: mediaDir, messages },
    human: messages.length === 0 ? 'no matching files' : messages.map(line).join('\n')
  };
}

async function cmdGet(inv: Invocation): Promise<Output> {
  const id = onlyArgument(inv.args, '<message-id>');
  const slug = account(inv);
  const msg = await findMessage(inv.deps.ctx, slug, id);
  if (!msg) {
    throw new CommandError('message_not_found', `no message ${id} in account ${slug}`, { id, account: slug });
  }
  if ((await requeueMedia(inv.deps.ctx, slug, id)) === 0) {
    throw new CommandError('no_media', `message ${id} has no media to download`, { id });
  }
  return {
    json: { id, requeued: true },
    human: `${oneLine(id)} queued again (${oneLine(msg.filename ?? msg.type)}): the bot tries it on its next round`
  };
}

/** Notices for a person (a paused model, one that ran out of attempts) go to
 *  stderr, one line each: stdout stays the command's answer. */
function noticesToStderr(deps: CliDeps): Pick<TranscriptionDeps, 'notify' | 'onExhausted'> {
  const notify = (notice: Notice) => deps.stderr(`${oneLine(notice.message)}\n`);
  return { notify, onExhausted: e => notify(exhaustedNotice(e)) };
}

async function cmdTranscribe(inv: Invocation): Promise<Output> {
  const needle = onlyArgument(inv.args, '<phone|name|message-id>');
  const slug = account(inv);
  const force = inv.flags['force'] === true;
  const { ctx } = inv.deps;
  const target = await audioTarget(ctx, slug, needle);
  if (!target) {
    throw new CommandError('no_audio', `no audio in chat "${needle}"`, { needle });
  }
  if (target.type !== 'audio' || target.media_status === null) {
    throw new CommandError('not_audio', `message ${target.id} is not a downloadable audio (${target.type})`, {
      id: target.id,
      type: target.type
    });
  }
  const transcribers = inv.deps.transcribers?.() ?? {};
  const result = await transcribeOnDemand(
    {
      ...ctx,
      mediaDir: inv.deps.mediaDir,
      polling: { sleep: inv.deps.sleep, intervalMs: POLL_MS, attempts: MEDIA_WAIT_POLLS },
      transcribers,
      now: inv.deps.now,
      ...noticesToStderr(inv.deps)
    },
    slug,
    target,
    force
  );
  if (result.kind === 'unavailable') {
    throw new CommandError(
      'transcriber_unavailable',
      `cannot transcribe: ${result.reason}; nothing was touched`,
      { reason: result.reason }
    );
  }
  if (result.kind === 'busy') {
    throw new CommandError(
      'transcription_busy',
      `audio ${result.audio.id} is being transcribed by another process; try again in a few minutes`,
      { id: result.audio.id }
    );
  }
  const { audio, stored, outcome, path } = result;
  const who = audio.from_me
    ? 'me'
    : oneLine(audio.sender_name ?? audio.chat_name ?? audio.chat_phone ?? audio.chat_jid);
  const human = [
    `${iso(audio.ts)} ${who} id=${oneLine(audio.id)}`,
    transcriptionBlock(
      'a',
      stored.transcription_a,
      stored.transcription_a_error,
      transcribers.a !== undefined
    ),
    transcriptionBlock(
      'b',
      stored.transcription_b,
      stored.transcription_b_error,
      transcribers.b !== undefined
    ),
    ...(['a', 'b'] as const)
      .filter(slot => outcome[slot] === 'paused')
      .map(
        slot => `${slot.toUpperCase()} paused: its transcriber cannot run for now (no attempt was counted)`
      ),
    `${oneLine(path)}${(['a', 'b'] as const).some(slot => outcome[slot] === 'failed') ? ' · a model failed: it is retried on its own (or use --force)' : ''}`
  ].join('\n');
  return { json: { untrusted: true, message: audio, path, outcome, ...stored }, human };
}

function backfillProgressLine(progress: BackfillProgress): string {
  return progress.phase === 'load'
    ? `backfill load: ${progress.done}/${progress.total} audios`
    : `backfill transcription: ${progress.done} audios`;
}

async function cmdAudioBackfill(inv: Invocation): Promise<Output> {
  noArguments(inv.args);
  const slug = stringFlag(inv.flags, 'account');
  const transcribers = inv.deps.transcribers?.() ?? {};
  const reason = unavailableReason(transcribers, ['a', 'b']);
  if (reason !== undefined) {
    throw new CommandError(
      'transcriber_unavailable',
      `audio-backfill cannot run: ${reason}; nothing was touched`,
      { reason }
    );
  }
  const summary = await audioBackfill(
    {
      ...inv.deps.ctx,
      mediaDir: inv.deps.mediaDir,
      transcribers,
      now: inv.deps.now,
      log: message => inv.deps.stderr(`${oneLine(message)}\n`),
      onProgress: progress => inv.deps.stderr(`${backfillProgressLine(progress)}\n`),
      ...noticesToStderr(inv.deps)
    },
    slug
  );
  return { json: summary, human: renderBackfill(summary, transcribers) };
}

function notRegular(path: string): CommandError {
  return new CommandError('file_not_regular', `${path} is not a regular file; nothing was queued`, { path });
}

/** A filesystem error about the attachment itself (not the media folder) as a
 *  plain error. Anything else is not the attachment's: `undefined`. */
function attachmentError(err: unknown, path: string): CommandError | undefined {
  const fsError = err as NodeJS.ErrnoException;
  if (!(err instanceof Error) || fsError.syscall === undefined || fsError.path !== path) {
    return undefined;
  }
  if (fsError.code === 'ENOENT' || fsError.code === 'ENOTDIR') {
    return new CommandError('file_not_found', `no file at ${path}; nothing was queued`, { path });
  }
  if (fsError.code === 'EISDIR') {
    return notRegular(path);
  }
  const reason = fsError.code ?? 'unknown';
  return new CommandError('file_unreadable', `cannot read ${path} (${reason}); nothing was queued`, {
    path,
    reason
  });
}

/** Before queueing: a missing path or a directory is a plain error, not a stack trace. */
async function checkFile(path: string): Promise<void> {
  const info = await stat(path).catch((err: unknown) => {
    throw attachmentError(err, path) ?? err;
  });
  if (!info.isFile()) {
    throw notRegular(path);
  }
}

async function cmdSend(inv: Invocation): Promise<{ output: Output; code: number }> {
  const to = onlyArgument(inv.args, '<phone|group@g.us>');
  const requestId = stringFlag(inv.flags, 'id');
  const file = stringFlag(inv.flags, 'file');
  const mime = stringFlag(inv.flags, 'mime');
  const text = stringFlag(inv.flags, 'text');
  if (requestId === undefined) {
    throw new UsageError('send needs --id <request-id>: it is what makes a repeat safe');
  }
  if (text === undefined && file === undefined) {
    throw new UsageError('send needs --text, --file or both');
  }
  if ((file === undefined) !== (mime === undefined)) {
    throw new UsageError('--file and --mime go together');
  }
  const slug = account(inv);
  if (file !== undefined) {
    await checkFile(file);
  }
  const row = await enqueueSend(
    inv.deps.ctx,
    {
      slug,
      requestId,
      to,
      text: text ?? '',
      newChat: inv.flags['new-chat'] === true,
      file: file === undefined ? undefined : { path: file, mime }
    },
    { mediaDir: inv.deps.mediaDir, now: inv.deps.now() }
  ).catch((err: unknown) => {
    // The file may change between the check and the read.
    throw (file === undefined ? undefined : attachmentError(err, file)) ?? err;
  });
  const outcome =
    inv.flags['wait'] === true
      ? await waitForOutcome(inv.deps.ctx, row, {
          sleep: inv.deps.sleep,
          intervalMs: POLL_MS,
          attempts: SEND_WAIT_POLLS
        })
      : row;
  // With --wait the exit code is the answer: only `sent` is 0.
  const code = inv.flags['wait'] === true && outcome.state !== 'sent' ? 1 : 0;
  return { output: { json: sendDocument(outcome), human: renderSend(outcome) }, code };
}

async function cmdSendStatus(inv: Invocation): Promise<Output> {
  const requestId = onlyArgument(inv.args, '<request-id>');
  const slug = account(inv);
  const row = await outgoingStatus(inv.deps.ctx, slug, requestId);
  if (!row) {
    throw new CommandError('send_not_found', `no send ${requestId} in account ${slug}`, {
      request_id: requestId,
      account: slug
    });
  }
  return { json: sendDocument(row), human: renderSend(row) };
}

const COMMANDS: Record<string, (inv: Invocation) => Promise<{ output: Output; code: number }>> = {
  status: async inv => ({ output: await cmdStatus(inv), code: 0 }),
  chats: async inv => ({ output: await cmdChats(inv), code: 0 }),
  chat: async inv => ({ output: await cmdChat(inv), code: 0 }),
  search: async inv => ({ output: await cmdSearch(inv), code: 0 }),
  list: async inv => ({ output: await cmdList(inv), code: 0 }),
  files: async inv => ({ output: await cmdFiles(inv), code: 0 }),
  get: async inv => ({ output: await cmdGet(inv), code: 0 }),
  transcribe: async inv => ({ output: await cmdTranscribe(inv), code: 0 }),
  'audio-backfill': async inv => ({ output: await cmdAudioBackfill(inv), code: 0 }),
  send: cmdSend,
  'send-status': async inv => ({ output: await cmdSendStatus(inv), code: 0 })
};

function checkFlags(command: string, flags: Flags): void {
  const allowed = new Set(['account', 'json', ...COMMAND_FLAGS[command]!]);
  const unknown = Object.keys(flags).find(name => !allowed.has(name));
  if (unknown !== undefined) {
    throw new UsageError(`${command} does not take --${unknown}`);
  }
  const valued = Object.keys(flags).find(name => BOOLEAN_FLAGS.has(name) && flags[name] !== true);
  if (valued !== undefined) {
    throw new UsageError(`--${valued} takes no value`);
  }
}

/** An empty argument is never what was meant: `chat ""` would match every chat. */
function checkArguments(args: string[]): void {
  if (args.some(value => value.trim() === '')) {
    throw new UsageError('empty argument');
  }
}

/** Codes whose `details` carry what a third party wrote: chat names, or the
 *  id of a stored message, which its sender chose. */
const UNTRUSTED_DETAILS: ReadonlySet<string> = new Set([
  'ambiguous_chat',
  'not_audio',
  'transcription_busy',
  'media_gone',
  'media_wait_timeout',
  'audio_missing',
  'audio_sha_mismatch'
]);

/** One JSON document per line, with nothing a line reader or a terminal could act on. */
function jsonLine(value: unknown): string {
  const text = JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
  return `${text}\n`;
}

function errorDocument(code: string, message: string, details: CoreErrorDetails): string {
  const error = { error: { code, message, details } };
  return jsonLine(UNTRUSTED_DETAILS.has(code) ? { untrusted: true, ...error } : error);
}

/** The candidates of an ambiguous lookup, one per line, so the person can narrow it. */
function candidates(err: CoreError): string {
  const matches = err.details['matches'];
  if (!Array.isArray(matches)) {
    return '';
  }
  return (matches as readonly ChatSummary[])
    .map(c => `\n  ${chatTitle(c.name, c.phone, c.jid)} (${oneLine(c.jid)}, ${c.messages} messages)`)
    .join('');
}

/**
 * Runs one command and returns its exit code: 0 done, 1 error, 2 usage error.
 * It never throws: an unexpected error is `internal`, exit 1.
 */
export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const { args, flags } = parseFlags(argv, BOOLEAN_FLAGS);
  const [command, ...rest] = args;
  const json = flags['json'] === true;
  try {
    if (command === undefined || command === 'help') {
      deps.stdout(`${usage(deps.program)}\n`);
      return 0;
    }
    const run = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
    if (run === undefined) {
      throw new UsageError(`unknown command: ${command}`);
    }
    checkFlags(command, flags);
    checkArguments(rest);
    const { output, code } = await run({ args: rest, flags, json, deps });
    deps.stdout(json ? jsonLine(output.json) : `${clean(output.human)}\n`);
    return code;
  } catch (err) {
    if (err instanceof UsageError) {
      deps.stderr(
        flags['json'] === undefined
          ? `error: ${oneLine(err.message)}\n\n${usage(deps.program)}\n`
          : jsonLine({ error: { code: 'usage', message: err.message } })
      );
      return 2;
    }
    if (err instanceof CoreError || err instanceof CommandError) {
      deps.stderr(
        json
          ? errorDocument(err.code, err.message, err.details)
          : `error: ${err.code}: ${oneLine(err.message)}${err instanceof CoreError ? candidates(err) : ''}\n`
      );
      return 1;
    }
    const message = oneLine(err instanceof Error ? err.message : String(err));
    deps.stderr(json ? jsonLine({ error: { code: 'internal', message } }) : `error: internal: ${message}\n`);
    return 1;
  }
}
