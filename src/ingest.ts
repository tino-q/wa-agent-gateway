/**
 * From a Baileys event to rows in the database. The glue between `mapping.ts`
 * (pure) and `store.ts` (writes), and **not a thin wrapper**: chat resolution,
 * chat upsert, dedupe and the error policy live here, so it is tested against
 * the test database.
 */
import type { proto } from 'baileys';
import { isGroupJid, jidPhone, mapMessage, resolveChatJid, type SkipReason } from './mapping.ts';
import type { CoreDb } from './db.ts';
import { errorText } from './media.ts';
import { insertMessage, logEvent, markEdited, markRevoked, upsertChat } from './store.ts';

export interface IngestDeps extends CoreDb {
  slug: string;
  /** LID → phone JID. The bot injects it from `signalRepository`. */
  resolvePn: (lid: string) => Promise<string | null>;
  /** Known chat name (the bot's cache, fed by `chats.upsert` and by the
   *  history sync `chats`). */
  chatName: (rawJid: string) => string | null;
  now: () => Date;
}

export interface IncomingMessage {
  key: proto.IMessageKey;
  message?: proto.IMessage | null;
  messageTimestamp?: unknown;
  pushName?: string | null;
}

export type IngestOutcome =
  | { kind: 'inserted' }
  | { kind: 'duplicate' }
  | { kind: 'edit' }
  | { kind: 'revoke' }
  | { kind: 'unknown' }
  | { kind: 'skipped'; reason: SkipReason }
  | { kind: 'error'; message: string };

/**
 * The chat name comes from the bot's cache and, failing that, from the incoming
 * message's `pushName`. In a group the `pushName` belongs to whoever wrote, not
 * to the group: using it there would rename the group after the last speaker.
 */
function chatNameFor(
  deps: IngestDeps,
  rawJid: string,
  msg: IncomingMessage,
  isGroup: boolean
): string | null {
  const known = deps.chatName(rawJid);
  if (known) {
    return known;
  }
  if (isGroup || msg.key.fromMe === true) {
    return null;
  }
  return msg.pushName ?? null;
}

export async function ingestMessage(deps: IngestDeps, msg: IncomingMessage): Promise<IngestOutcome> {
  const rawJid = msg.key.remoteJid;
  if (!rawJid || !msg.key.id) {
    return { kind: 'skipped', reason: 'no_key' };
  }
  if (rawJid === 'status@broadcast') {
    return { kind: 'skipped', reason: 'status_broadcast' };
  }

  try {
    const { jid, lid } = await resolveChatJid(rawJid, deps.resolvePn);
    const mapped = mapMessage(msg, { slug: deps.slug, chatJid: jid });

    if (mapped.kind === 'skipped') {
      return mapped;
    }

    if (mapped.kind === 'revoke') {
      await markRevoked(
        deps,
        { slug: deps.slug, chat_jid: jid, id: mapped.targetId, from_me: msg.key.fromMe === true },
        deps.now()
      );
      return { kind: 'revoke' };
    }

    const isGroup = isGroupJid(jid);
    await upsertChat(deps, {
      slug: deps.slug,
      jid,
      lid,
      name: chatNameFor(deps, rawJid, msg, isGroup),
      phone: jidPhone(jid),
      is_group: isGroup,
      last_message_at: mapped.row.ts
    });

    const inserted = await insertMessage(deps, mapped.row);

    if (mapped.kind === 'edit') {
      // The original is marked as edited: a corrected price cannot keep
      // showing as current.
      await markEdited(
        deps,
        { slug: deps.slug, chat_jid: jid, id: mapped.targetId, from_me: mapped.row.from_me },
        mapped.row.ts
      );
      return { kind: 'edit' };
    }

    if (mapped.kind === 'unknown') {
      // The gap has to be visible: the row is stored (with the whole `raw`),
      // and the type we could not read is logged so these can be found.
      await logEvent(deps, {
        slug: deps.slug,
        type: 'unknown_type',
        chatJid: jid,
        metadata: { typeKey: mapped.typeKey, id: mapped.row.id }
      });
      return { kind: 'unknown' };
    }

    return inserted ? { kind: 'inserted' } : { kind: 'duplicate' };
  } catch (err) {
    // One message that blows up cannot take the rest of the batch with it: the
    // history sync delivers thousands at once, and aborting would hide the gap.
    const message = errorText(err);
    await logEvent(deps, {
      slug: deps.slug,
      type: 'ingest_error',
      chatJid: rawJid,
      metadata: { id: msg.key.id, error: message }
    }).catch(() => undefined);
    return { kind: 'error', message };
  }
}

export type IngestCounters = Record<IngestOutcome['kind'], number>;

export function emptyCounters(): IngestCounters {
  return { inserted: 0, duplicate: 0, edit: 0, revoke: 0, unknown: 0, skipped: 0, error: 0 };
}

/** Sequential on purpose: order matters (an edit after its original) and
 *  parallelism against the same database buys nothing here. */
export async function ingestBatch(deps: IngestDeps, messages: IncomingMessage[]): Promise<IngestCounters> {
  const counters = emptyCounters();
  for (const msg of messages) {
    const outcome = await ingestMessage(deps, msg);
    counters[outcome.kind] += 1;
  }
  return counters;
}

/** History sync `chats` carry a name and little else: they are upserted even
 *  before any message from them has arrived. */
export async function ingestChats(
  deps: IngestDeps,
  chats: { id?: string | null; name?: string | null }[]
): Promise<number> {
  let count = 0;
  for (const chat of chats) {
    if (!chat.id || chat.id === 'status@broadcast') {
      continue;
    }
    const { jid, lid } = await resolveChatJid(chat.id, deps.resolvePn);
    await upsertChat(deps, {
      slug: deps.slug,
      jid,
      lid,
      name: chat.name ?? null,
      phone: jidPhone(jid),
      is_group: isGroupJid(jid),
      last_message_at: null
    });
    count += 1;
  }
  return count;
}
