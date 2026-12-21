/**
 * The read side: what a host shows to people. All read-only; the writes
 * (requeueing a media download, for example) live in `store.ts`.
 */
import type { Knex } from 'knex';
import { table, type CoreDb } from './db.ts';
import { CoreError } from './errors.ts';

export interface ChatSummary {
  jid: string;
  lid: string | null;
  name: string | null;
  phone: string | null;
  is_group: boolean;
  last_message_at: Date | null;
  messages: number;
}

const CHAT_COLUMNS = ['c.jid', 'c.lid', 'c.name', 'c.phone', 'c.is_group', 'c.last_message_at'];

function chatsBase(ctx: CoreDb, slug: string): Knex.QueryBuilder {
  return table(ctx, 'wa_chats as c')
    .where('c.slug', slug)
    .leftJoin('wa_messages as m', function () {
      this.on('m.slug', '=', 'c.slug').andOn('m.chat_jid', '=', 'c.jid');
    })
    .select(...CHAT_COLUMNS)
    .count({ messages: 'm.id' })
    .groupBy(...CHAT_COLUMNS);
}

function asChatSummaries(rows: (Omit<ChatSummary, 'messages'> & { messages: string })[]): ChatSummary[] {
  return rows.map(row => ({ ...row, messages: Number(row.messages) }));
}

export async function listChats(ctx: CoreDb, slug: string, limit = 200): Promise<ChatSummary[]> {
  const rows = await chatsBase(ctx, slug).orderByRaw('c.last_message_at desc nulls last').limit(limit);
  return asChatSummaries(rows);
}

/**
 * Resolves a phone or a name to chats. Phones are compared by digits only
 * (`+1 555 010-0001` and `15550100001` are the same number); names go through
 * `ILIKE`, which does not degrade with `pg_trgm` on `wa_chats.name`.
 */
export async function findChats(ctx: CoreDb, slug: string, needle: string): Promise<ChatSummary[]> {
  const digits = needle.replace(/\D/g, '');
  const rows = await chatsBase(ctx, slug)
    .where(builder => {
      builder.whereILike('c.name', `%${needle}%`).orWhereILike('c.jid', `%${needle}%`);
      if (digits !== '') {
        builder.orWhereILike('c.phone', `%${digits}%`);
      }
    })
    .orderByRaw('c.last_message_at desc nulls last')
    .limit(20);
  return asChatSummaries(rows);
}

/**
 * A chat asked for by phone, name or alias. With several candidates none is
 * picked: `ambiguous_chat` is thrown with the list. Silently showing the wrong
 * conversation is worse than asking to narrow the search. `aliases` (lowercase
 * name → phone) come from the caller; the core ships none.
 */
export async function resolveChat(
  ctx: CoreDb,
  slug: string,
  needle: string,
  aliases: Readonly<Record<string, string>> = {}
): Promise<ChatSummary> {
  const key = needle.toLowerCase();
  const matches = await findChats(ctx, slug, Object.hasOwn(aliases, key) ? aliases[key]! : needle);
  if (matches.length === 0) {
    throw new CoreError('no_chat_match', `no chat matches "${needle}"`, { needle });
  }
  if (matches.length > 1) {
    throw new CoreError('ambiguous_chat', `"${needle}" matches ${matches.length} chats`, {
      needle,
      matches
    });
  }
  return matches[0]!;
}

export interface MessageView {
  id: string;
  chat_jid: string;
  chat_name: string | null;
  chat_phone: string | null;
  from_me: boolean;
  sender_name: string | null;
  ts: Date;
  type: string;
  body: string | null;
  filename: string | null;
  mime: string | null;
  media_path: string | null;
  media_status: string | null;
  edits: string | null;
  edited_at: Date | null;
  revoked_at: Date | null;
  /** Only in `searchMessages`: the piece of each transcription with the matched word. */
  snippet_a?: string | null;
  snippet_b?: string | null;
}

const MESSAGE_COLUMNS = [
  'm.id',
  'm.chat_jid',
  'c.name as chat_name',
  'c.phone as chat_phone',
  'm.from_me',
  'm.sender_name',
  'm.ts',
  'm.type',
  'm.body',
  'm.filename',
  'm.mime',
  'm.media_path',
  'm.media_status',
  'm.edits',
  'm.edited_at',
  'm.revoked_at'
];

function messagesBase(ctx: CoreDb, slug: string): Knex.QueryBuilder {
  return table(ctx, 'wa_messages as m')
    .where('m.slug', slug)
    .leftJoin('wa_chats as c', function () {
      this.on('c.slug', '=', 'm.slug').andOn('c.jid', '=', 'm.chat_jid');
    })
    .select(...MESSAGE_COLUMNS);
}

/** The last N, returned in chronological order: reading a conversation
 *  backwards is awkward, but asking for "the last ones" in forward order is
 *  impossible. */
export async function chatMessages(
  ctx: CoreDb,
  slug: string,
  chatJid: string,
  tail: number
): Promise<MessageView[]> {
  const rows: MessageView[] = await messagesBase(ctx, slug)
    .where('m.chat_jid', chatJid)
    .orderBy('m.ts', 'desc')
    .limit(tail);
  return rows.reverse();
}

export type FileType = 'pdf' | 'img' | 'audio' | 'video' | 'doc';

const TYPE_FILTERS: Record<FileType, (q: Knex.QueryBuilder) => void> = {
  pdf: q => {
    q.where('m.mime', 'like', 'application/pdf%');
  },
  img: q => {
    q.where('m.type', 'image');
  },
  audio: q => {
    q.where('m.type', 'audio');
  },
  video: q => {
    q.where('m.type', 'video');
  },
  doc: q => {
    q.where('m.type', 'document');
  }
};

export interface SearchFilters {
  type?: FileType;
  chatJid?: string;
  since?: Date;
  limit?: number;
}

/** Postgres text search configuration when the host does not choose one. */
export const DEFAULT_SEARCH_CONFIG = 'simple';

/**
 * The search configuration the `search` column was built with, taken from
 * its expression (`to_tsvector('simple'::regconfig, …)`). If the expression
 * names more than one, or none, there is no single answer: `null`.
 */
export function parseSearchConfig(expression: string): string | null {
  const names = new Set(
    [...expression.matchAll(/'([^']+)'::regconfig/g)].map(m => m[1]!.replace(/^pg_catalog\./, ''))
  );
  return names.size === 1 ? [...names][0]! : null;
}

/** What Postgres answers for a configuration name that does not exist or cannot be read. */
const UNKNOWN_REGCONFIG = new Set(['42704', '42601', '3F000', '42602']);

/**
 * Compared in Postgres, not as text: `public.en` and `en` (or
 * `pg_catalog.english` and `english`) can be the same configuration. A name that
 * does not exist equals nothing.
 */
async function sameRegconfig(db: Knex, a: string, b: string): Promise<boolean> {
  try {
    const result = (await db.raw('select ?::regconfig = ?::regconfig as same', [a, b])) as {
      rows: { same: boolean }[];
    };
    return result.rows[0]!.same;
  } catch (err) {
    if (UNKNOWN_REGCONFIG.has((err as { code?: string }).code ?? '')) {
      return false;
    }
    throw err;
  }
}

/**
 * Searches use the configured text search configuration, but the `search`
 * column was built with its own: if they differ, searches miss what they
 * should find. Better not to start than to search wrongly in silence.
 */
export async function assertSearchConfig(ctx: CoreDb, config: string): Promise<void> {
  const { expression, generated } = await generatedSearchConfig(ctx);
  if (generated === null || !(await sameRegconfig(ctx.db, generated, config))) {
    const found =
      generated === null
        ? `an expression that could not be read (${expression ?? 'missing column'})`
        : `'${generated}'`;
    throw new CoreError(
      'search_config_mismatch',
      `search is configured with '${config}' but ${ctx.schema}.wa_messages.search is built with ${found}`,
      { config, table: `${ctx.schema}.wa_messages`, generated, expression: expression ?? null }
    );
  }
}

/** The text search configuration `wa_messages.search` was built with, and
 *  the expression it was read from (`undefined` if the column is missing). */
export async function generatedSearchConfig(
  ctx: CoreDb
): Promise<{ expression: string | undefined; generated: string | null }> {
  const result = (await ctx.db.raw(
    `select pg_get_expr(d.adbin, d.adrelid) as expression
       from pg_attribute a
       join pg_class c on c.oid = a.attrelid
       join pg_namespace n on n.oid = c.relnamespace
       join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where n.nspname = ? and c.relname = ? and a.attname = 'search' and not a.attisdropped`,
    [ctx.schema, 'wa_messages']
  )) as { rows: { expression: string }[] };
  const expression = result.rows[0]?.expression;
  return { expression, generated: expression === undefined ? null : parseSearchConfig(expression) };
}

// An audio has no body: without the piece of transcription, a search result
// for it would not show why it matched. The matched word goes between
// asterisks.
const HEADLINE_OPTIONS = 'MaxWords=18, MinWords=8, MaxFragments=1, StartSel=*, StopSel=*';

function snippet(db: Knex, slot: 'a' | 'b', query: string, config: string): Knex.Raw {
  return db.raw(
    `case when m.transcription_${slot} is null then null else ts_headline(?::regconfig, m.transcription_${slot}->>'text', websearch_to_tsquery(?::regconfig, ?), '${HEADLINE_OPTIONS}') end as snippet_${slot}`,
    [config, config, query]
  );
}

/**
 * Full text over body **and filename** (the generated `search` column).
 * `websearch_to_tsquery` because it is the syntax everyone already knows:
 * quotes for an exact phrase, `or`, `-word`.
 */
export async function searchMessages(
  ctx: CoreDb,
  slug: string,
  query: string,
  filters: SearchFilters = {},
  config = DEFAULT_SEARCH_CONFIG
): Promise<MessageView[]> {
  const q = messagesBase(ctx, slug)
    .select(snippet(ctx.db, 'a', query, config), snippet(ctx.db, 'b', query, config))
    .whereRaw('m.search @@ websearch_to_tsquery(?::regconfig, ?)', [config, query]);
  if (filters.type) {
    TYPE_FILTERS[filters.type](q);
  }
  if (filters.chatJid) {
    q.where('m.chat_jid', filters.chatJid);
  }
  if (filters.since) {
    q.where('m.ts', '>=', filters.since);
  }
  return q.orderBy('m.ts', 'desc').limit(filters.limit ?? 50);
}

export function isFileType(value: string): value is FileType {
  return Object.hasOwn(TYPE_FILTERS, value);
}

export interface FileFilters extends SearchFilters {
  type?: FileType;
}

/** Everything with media, downloaded or not: the status is part of the answer.
 *  Saying "no files" when the downloads actually failed would be a lie. */
export async function listFiles(
  ctx: CoreDb,
  slug: string,
  filters: FileFilters = {}
): Promise<MessageView[]> {
  const q = messagesBase(ctx, slug).whereNotNull('m.media_status');
  if (filters.type) {
    TYPE_FILTERS[filters.type](q);
  }
  if (filters.chatJid) {
    q.where('m.chat_jid', filters.chatJid);
  }
  if (filters.since) {
    q.where('m.ts', '>=', filters.since);
  }
  return q.orderBy('m.ts', 'desc').limit(filters.limit ?? 50);
}

export interface StoredTranscription {
  model: string;
  text: string;
  language: string | null;
}

export interface MessageWithTranscriptions extends MessageView {
  sender_jid: string | null;
  transcription_a: StoredTranscription | null;
  transcription_b: StoredTranscription | null;
  transcription_a_error: string | null;
  transcription_b_error: string | null;
  transcription_a_attempts: number;
  transcription_b_attempts: number;
}

/**
 * Everything in the account since an instant (inclusive), oldest first: it is
 * for reading what is new in one go, not for searching. Returns `limit + 1` so
 * the caller knows whether something was left out without counting the table.
 * The tie-break by chat and id keeps the order stable between two runs.
 */
export async function messagesSince(
  ctx: CoreDb,
  slug: string,
  since: Date,
  limit: number
): Promise<MessageWithTranscriptions[]> {
  return messagesBase(ctx, slug)
    .select(
      'm.sender_jid',
      'm.transcription_a',
      'm.transcription_b',
      'm.transcription_a_error',
      'm.transcription_b_error',
      'm.transcription_a_attempts',
      'm.transcription_b_attempts'
    )
    .where('m.ts', '>=', since)
    .orderBy([{ column: 'm.ts' }, { column: 'm.chat_jid' }, { column: 'm.id' }])
    .limit(limit + 1);
}

/** The instant of the account's last stored message, or `null` if it has none:
 *  tells a quiet day apart from a misspelled account. */
export async function lastMessageAt(ctx: CoreDb, slug: string): Promise<Date | null> {
  const row = await table(ctx, 'wa_messages').where({ slug }).max({ ts: 'ts' }).first();
  return row?.ts ?? null;
}

export async function findMessage(ctx: CoreDb, slug: string, id: string): Promise<MessageView | undefined> {
  return messagesBase(ctx, slug).where('m.id', id).first();
}

export async function findMessageByKey(
  ctx: CoreDb,
  slug: string,
  key: { chat_jid: string; id: string; from_me: boolean }
): Promise<MessageView | undefined> {
  return messagesBase(ctx, slug)
    .where({ 'm.chat_jid': key.chat_jid, 'm.id': key.id, 'm.from_me': key.from_me })
    .first();
}

export async function lastAudio(
  ctx: CoreDb,
  slug: string,
  chatJid: string
): Promise<MessageView | undefined> {
  return messagesBase(ctx, slug)
    .where('m.chat_jid', chatJid)
    .where('m.type', 'audio')
    .orderBy('m.ts', 'desc')
    .first();
}

/**
 * What a transcription is asked for: the message with that id, or else the
 * last audio of the chat the needle resolves to (`resolveChat`, with its
 * errors). `undefined` if that chat has no audio. The message found by id may
 * be of any type: checking it is an audio is up to the caller.
 */
export async function audioTarget(
  ctx: CoreDb,
  slug: string,
  needle: string,
  aliases: Readonly<Record<string, string>> = {}
): Promise<MessageView | undefined> {
  return (
    (await findMessage(ctx, slug, needle)) ??
    (await lastAudio(ctx, slug, (await resolveChat(ctx, slug, needle, aliases)).jid))
  );
}

export interface ChatCoverage {
  jid: string;
  name: string | null;
  phone: string | null;
  messages: number;
  oldest: Date;
  newest: Date;
}

export interface SyncCounter {
  sync_type: string;
  events: number;
  inserted: number;
}

export interface StatusReport {
  slug: string;
  connection: { type: string; created_at: Date } | null;
  heartbeat: Date | null;
  syncs: SyncCounter[];
  chats: ChatCoverage[];
  media: Record<string, number>;
  messages: number;
  unknown_types: number;
  errors: number;
}

const CONNECTION_TYPES = ['connected', 'disconnected', 'logged_out'];

async function countRows(query: Knex.QueryBuilder): Promise<number> {
  const rows = (await query.count({ n: '*' })) as { n: string }[];
  return Number(rows[0]?.n ?? 0);
}

/**
 * Everything needed to answer "is this alive, and how far did it get?". The
 * backlog coverage **is measured, not assumed**: the oldest message per chat is
 * the number to check against the phone.
 */
export interface StatusOptions {
  /** Other `wa_events.metadata` keys that counted inserted messages in older
   *  history-sync events. `inserted` wins; then these, in order. */
  legacyCounterKeys?: readonly string[];
}

export async function statusReport(
  ctx: CoreDb,
  slug: string,
  options: StatusOptions = {}
): Promise<StatusReport> {
  const { db } = ctx;
  const legacyKeys = options.legacyCounterKeys ?? [];
  const legacyCounters = legacyKeys.map(() => '(metadata->>?)::int, ').join('');
  const connection = await table(ctx, 'wa_events')
    .where({ slug })
    .whereIn('type', CONNECTION_TYPES)
    .orderBy('created_at', 'desc')
    .first('type', 'created_at');

  const lastHeartbeat = await table(ctx, 'wa_events')
    .where({ slug, type: 'heartbeat' })
    .orderBy('created_at', 'desc')
    .first('created_at');

  const syncs = await table(ctx, 'wa_events')
    .where({ slug, type: 'history_sync' })
    .select(db.raw("coalesce(metadata->>'syncType', 'unknown') as sync_type"))
    .count({ events: '*' })
    .sum({
      inserted: db.raw(`coalesce((metadata->>'inserted')::int, ${legacyCounters}0)`, legacyKeys)
    })
    .groupBy('sync_type')
    .orderBy('sync_type');

  const chats = await table(ctx, 'wa_messages as m')
    .where('m.slug', slug)
    .leftJoin('wa_chats as c', function () {
      this.on('c.slug', '=', 'm.slug').andOn('c.jid', '=', 'm.chat_jid');
    })
    .select('m.chat_jid as jid', 'c.name', 'c.phone')
    .count({ messages: '*' })
    .min({ oldest: 'm.ts' })
    .max({ newest: 'm.ts' })
    .groupBy('m.chat_jid', 'c.name', 'c.phone')
    .orderByRaw('max(m.ts) desc');

  const media = await table(ctx, 'wa_messages')
    .where({ slug })
    .whereNotNull('media_status')
    .select('media_status')
    .count({ n: '*' })
    .groupBy('media_status')
    .orderBy('media_status');

  const messages = await countRows(table(ctx, 'wa_messages').where({ slug }));
  const unknownTypes = await countRows(table(ctx, 'wa_events').where({ slug, type: 'unknown_type' }));
  const errors = await countRows(table(ctx, 'wa_events').where({ slug, type: 'ingest_error' }));

  return {
    slug,
    connection: connection ?? null,
    heartbeat: lastHeartbeat?.created_at ?? null,
    syncs: (syncs as { sync_type: string; events: string; inserted: string | null }[]).map(row => ({
      sync_type: row.sync_type,
      events: Number(row.events),
      inserted: Number(row.inserted ?? 0)
    })),
    chats: (chats as (Omit<ChatCoverage, 'messages'> & { messages: string })[]).map(row => ({
      ...row,
      messages: Number(row.messages)
    })),
    media: Object.fromEntries(
      (media as { media_status: string; n: string }[]).map(row => [row.media_status, Number(row.n)])
    ),
    messages,
    unknown_types: unknownTypes,
    errors
  };
}
