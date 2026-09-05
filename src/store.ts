/**
 * The gateway's writes. The bot writes **straight to Postgres** (no HTTP hop
 * through another server), so this module is the whole write surface of the
 * system.
 */
import { table, type CoreDb } from './db.ts';
import type { MediaStatus, MessageRow } from './mapping.ts';
import { retryDelayMs } from './media.ts';
import { findMessageByKey, type MessageView } from './queries.ts';
import { CoreError } from './errors.ts';
import type { Polling } from './config.ts';

/** Media queue lease: if the drainer dies halfway through a download, the row
 *  becomes available again after this long instead of staying claimed. */
const MEDIA_LEASE_MS = 10 * 60 * 1000;

/** Heartbeats are liveness telemetry, not history: past this age they are of
 *  no use to anyone and only bloat the table. */
const HEARTBEAT_RETENTION_DAYS = 7;

export interface ChatUpsert {
  slug: string;
  jid: string;
  lid: string | null;
  name: string | null;
  phone: string | null;
  is_group: boolean;
  last_message_at: Date | null;
}

/**
 * Name and LID are **filled in, never overwritten**: history sync delivers the
 * chat name in one event and the messages in another, and the second must not
 * erase what the first brought. `last_message_at` keeps the newest
 * (`greatest` ignores NULLs).
 */
export async function upsertChat(ctx: CoreDb, chat: ChatUpsert): Promise<void> {
  await ctx.db.raw(
    `insert into ??.?? as c (slug, jid, lid, name, phone, is_group, last_message_at)
     values (?, ?, ?, ?, ?, ?, ?)
     on conflict (slug, jid) do update set
       lid = coalesce(excluded.lid, c.lid),
       name = coalesce(excluded.name, c.name),
       phone = coalesce(excluded.phone, c.phone),
       is_group = excluded.is_group,
       last_message_at = greatest(c.last_message_at, excluded.last_message_at)`,
    [
      ctx.schema,
      'wa_chats',
      chat.slug,
      chat.jid,
      chat.lid,
      chat.name,
      chat.phone,
      chat.is_group,
      chat.last_message_at
    ]
  );
}

/**
 * The LID ↔ phone pair already archived. It backs up
 * `lidMapping.getPNForLID`: the socket's mapping lives in the auth dir and a
 * re-link starts without it, so history sync used to re-ingest every contact's
 * history under the `@lid` — duplicated, because the primary key includes
 * `chat_jid`.
 */
export async function phoneJidForLid(ctx: CoreDb, slug: string, lid: string): Promise<string | null> {
  const rows = (await table(ctx, 'wa_chats')
    .where({ slug, lid })
    .whereNot('jid', 'like', '%@lid')
    .limit(2)
    .select('jid')) as { jid: string }[];
  // Two phones with the same LID: ambiguous. Better to stay under the LID than
  // to archive one contact's history under someone else's phone.
  return rows.length === 1 ? rows[0]!.jid : null;
}

/**
 * `ON CONFLICT DO NOTHING` — first one in wins. History sync and
 * `messages.upsert` overlap by design (and a restart in the middle of a sync
 * starts it over): **this is the dedupe**. Returns whether the row was new,
 * which is all counting needs.
 */
export async function insertMessage(ctx: CoreDb, row: MessageRow): Promise<boolean> {
  const inserted = (await table(ctx, 'wa_messages')
    .insert(row)
    .onConflict(['slug', 'chat_jid', 'id', 'from_me'])
    .ignore()
    .returning('id')) as unknown[];
  return inserted.length > 0;
}

export interface MessageKey {
  slug: string;
  chat_jid: string;
  id: string;
  from_me: boolean;
}

/** Marks the original row as edited. The caller inserts the new row (with the
 *  corrected text) separately. */
export async function markEdited(ctx: CoreDb, key: MessageKey, at: Date): Promise<number> {
  return table(ctx, 'wa_messages').where(key).update({ edited_at: at });
}

export async function markRevoked(ctx: CoreDb, key: MessageKey, at: Date): Promise<number> {
  return table(ctx, 'wa_messages').where(key).update({ revoked_at: at });
}

/** The core's event types. A host can log its own (see `logEvent`). */
export type EventType =
  | 'connected'
  | 'disconnected'
  | 'logged_out'
  | 'ingest_error'
  | 'media_error'
  | 'unknown_type'
  | 'history_sync'
  | 'history_status'
  | 'heartbeat';

export interface WaEvent<T extends string = EventType> {
  slug: string;
  type: T;
  chatJid?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** `T` is the event type: the core's unless the host names its own
 *  (`logEvent<MyTypes>(…)`); it is not inferred, so a misspelled type fails. */
export async function logEvent<T extends string = EventType>(
  ctx: CoreDb,
  event: WaEvent<NoInfer<T>>
): Promise<void> {
  await table(ctx, 'wa_events').insert({
    slug: event.slug,
    type: event.type,
    chat_jid: event.chatJid ?? null,
    metadata: event.metadata ? JSON.stringify(event.metadata) : null
  });
}

/**
 * Heartbeat for an external watchdog. **The bot cannot report its own death**:
 * the watchdog looks at this timestamp and alerts when it gets old, whatever
 * the bot thinks of itself.
 */
export async function heartbeat(ctx: CoreDb, slug: string, state: string): Promise<void> {
  await logEvent(ctx, { slug, type: 'heartbeat', metadata: { state } });
  await table(ctx, 'wa_events')
    .where({ slug, type: 'heartbeat' })
    .andWhereRaw(`created_at < now() - interval '${HEARTBEAT_RETENTION_DAYS} days'`)
    .del();
}

export interface MediaJob {
  slug: string;
  chat_jid: string;
  id: string;
  from_me: boolean;
  mime: string | null;
  filename: string | null;
  media_attempts: number;
  raw: unknown;
}

/**
 * Claims work from the media queue. `FOR UPDATE SKIP LOCKED` + lease: two
 * drainers running at once never download the same file twice, and a crash
 * does not leave rows claimed forever.
 *
 * The predicate is the one of the partial index `idx_wa_messages_media_queue`.
 *
 * Newest first on purpose: media older than about a month is no longer on
 * WhatsApp's CDN, so starting with the old ones would spend all the concurrency
 * on 404s.
 */
export async function claimMediaJobs(
  ctx: CoreDb,
  slug: string,
  limit: number,
  now: Date
): Promise<MediaJob[]> {
  const lease = new Date(now.getTime() + MEDIA_LEASE_MS);
  // Materialize once: a nested-loop plan can otherwise re-evaluate LIMIT for each updated row.
  const result = await ctx.db.raw(
    `with pick as materialized (
       select slug, chat_jid, id, from_me from ??.??
       where slug = ?
         and media_status in ('pending', 'failed_retryable')
         and (media_next_try_at is null or media_next_try_at <= ?)
       order by ts desc
       limit ?
       for update skip locked
     )
     update ??.?? m
     set media_attempts = m.media_attempts + 1, media_next_try_at = ?
     from pick
     where m.slug = pick.slug and m.chat_jid = pick.chat_jid
       and m.id = pick.id and m.from_me = pick.from_me
     returning m.slug, m.chat_jid, m.id, m.from_me, m.mime, m.filename, m.media_attempts, m.raw`,
    [ctx.schema, 'wa_messages', slug, now, limit, ctx.schema, 'wa_messages', lease]
  );
  return (result as { rows: MediaJob[] }).rows;
}

export async function markMediaDownloaded(
  ctx: CoreDb,
  key: MessageKey,
  path: string,
  size: number,
  audio: Buffer | null
): Promise<void> {
  await table(ctx, 'wa_messages')
    .where(key)
    .update({
      media_status: 'downloaded' satisfies MediaStatus,
      media_path: path,
      size,
      // Only audio also goes to the database (the worker transcribes it). A
      // re-download overwrites the copy: it is the new file. `undefined` = leave as is.
      audio: audio ?? undefined,
      media_error: null,
      media_next_try_at: null
    });
}

export async function markMediaFailed(
  ctx: CoreDb,
  key: MessageKey,
  failure: { status: MediaStatus; reason: string },
  attempts: number,
  now: Date
): Promise<void> {
  await table(ctx, 'wa_messages')
    .where(key)
    .update({
      media_status: failure.status,
      media_error: failure.reason.slice(0, 500),
      media_next_try_at:
        failure.status === 'failed_retryable' ? new Date(now.getTime() + retryDelayMs(attempts)) : null
    });
}

/**
 * Requeues only if the download failed. A `pending` one is already the
 * drainer's (the lease lives in `media_next_try_at`): clearing its lease would
 * start a second download of the same file while the first one is writing. By
 * full key: the id alone is not unique.
 */
export async function requeueFailedMedia(ctx: CoreDb, key: MessageKey): Promise<number> {
  return table(ctx, 'wa_messages')
    .where(key)
    .whereIn('media_status', ['failed_retryable', 'failed_permanent'] satisfies MediaStatus[])
    .update({
      media_status: 'pending' satisfies MediaStatus,
      media_attempts: 0,
      media_next_try_at: null,
      media_error: null
    });
}

/**
 * Waits for the bot to download a media file; if the download had failed, it
 * requeues it first (like `requeueMedia`). Returns the downloaded message.
 * Throws `media_gone` if WhatsApp no longer has it and `media_wait_timeout` if
 * it did not arrive within the wait (default 60 polls every 2 s).
 */
export async function downloadNow(ctx: CoreDb, key: MessageKey, polling: Polling): Promise<MessageView> {
  const { sleep, intervalMs = 2_000, attempts = 60 } = polling;
  await requeueFailedMedia(ctx, key);
  for (let i = 0; i < attempts; i += 1) {
    await sleep(intervalMs);
    const msg = await findMessageByKey(ctx, key.slug, key);
    if (msg?.media_status === ('downloaded' satisfies MediaStatus)) {
      return msg;
    }
    if (msg?.media_status === ('failed_permanent' satisfies MediaStatus)) {
      throw new CoreError('media_gone', `media ${key.id} is no longer available on WhatsApp`, { id: key.id });
    }
  }
  throw new CoreError('media_wait_timeout', `media ${key.id} still not downloaded`, {
    id: key.id,
    waitedMs: attempts * intervalMs
  });
}

/**
 * Puts a media file back in the queue with its attempt counter at zero. Works
 * even on a `failed_permanent` one: it is the only way to ask for a retry after
 * a 404 by hand, knowing it will probably fail again (best effort).
 */
export async function requeueMedia(ctx: CoreDb, slug: string, messageId: string): Promise<number> {
  return table(ctx, 'wa_messages')
    .where({ slug, id: messageId })
    .whereNotNull('media_status')
    .update({
      media_status: 'pending' satisfies MediaStatus,
      media_attempts: 0,
      media_next_try_at: null,
      media_error: null
    });
}
