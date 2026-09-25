import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import type { AnyMessageContent, WAMessage } from 'baileys';
import { table, type CoreDb } from './db.ts';
import { CoreError, isNotSent, storedErrorText } from './errors.ts';
import type { Polling } from './config.ts';

export interface Outgoing {
  slug: string;
  request_id: string;
  chat_jid: string;
  body: string;
  message_id: string;
  state: 'pending' | 'sending' | 'sent' | 'uncertain' | 'expired' | 'cancelled' | 'failed';
  error: string | null;
  expires_at: Date;
  not_before: Date;
  created_at: Date;
  media_path: string | null;
  mime: string | null;
  filename: string | null;
}

export interface OutgoingFile {
  media_path: string;
  mime: string | null;
  filename: string | null;
}

export async function outgoingStatus(ctx: CoreDb, slug: string, id: string): Promise<Outgoing | undefined> {
  const row = (await table(ctx, 'wa_outbox').where({ slug, request_id: id }).first()) as Outgoing | undefined;
  return row && expireIfDue(ctx, row, new Date());
}

/**
 * A `pending` send whose minute has passed at `now` is `expired`: it is
 * persisted and returned as such, so no reader ever sees a `pending` that will
 * not go out. Any other row comes back as it is.
 */
async function expireIfDue(ctx: CoreDb, row: Outgoing, now: Date): Promise<Outgoing> {
  if (row.state !== 'pending' || new Date(row.expires_at).getTime() > now.getTime()) {
    return row;
  }
  const where = { slug: row.slug, request_id: row.request_id };
  const [expired] = (await table(ctx, 'wa_outbox')
    .where({ ...where, state: 'pending' })
    .update({ state: 'expired' })
    .returning('*')) as Outgoing[];
  return expired ?? ((await table(ctx, 'wa_outbox').where(where).first()) as Outgoing);
}

const GROUP_JID = /^\d{10,30}(-\d{1,20})?@g\.us$/;

export interface SendRequest {
  slug: string;
  requestId: string;
  /** Full phone number, a group JID (`...@g.us`) or a key of `aliases`. */
  to: string;
  text: string;
  newChat?: boolean;
  /** File to send, from any path: it is copied into the media folder. */
  file?: { path: string; mime?: string };
}

export interface SendContext {
  /** Media root; attachments go to `outgoing/<sha256>` inside it. */
  mediaDir: string;
  now: Date;
  /** Lowercase name to phone. The core ships none. */
  aliases?: Readonly<Record<string, string>>;
}

/** An attachment ready to queue: the columns it will have, and the step that
 *  puts its file in place, run only when the send is new. */
interface PreparedAttachment {
  file: OutgoingFile;
  store: () => Promise<void>;
}

/**
 * The attachment's copy goes to `outgoing/<sha256>` (0600, atomically: temp
 * file and rename), so the send does not depend on the original still being
 * there when the bot picks it up.
 */
function prepareAttachment(
  mediaDir: string,
  bytes: Buffer,
  file: { path: string; mime?: string }
): PreparedAttachment {
  const hash = createHash('sha256').update(bytes).digest('hex');
  const directory = join(mediaDir, 'outgoing');
  return {
    file: {
      media_path: join('outgoing', hash),
      mime: file.mime ?? 'application/octet-stream',
      filename: basename(file.path)
    },
    store: async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const path = join(directory, hash);
      const temporary = `${path}.${randomUUID()}.tmp`;
      await writeFile(temporary, bytes, { mode: 0o600 });
      await rename(temporary, path);
    }
  };
}

/**
 * Queues a send requested by a person: resolves the target (group, alias or
 * phone), reads the attachment, validates like `enqueueText` and only then
 * copies the attachment into the media folder and queues. An unreadable
 * attachment fails before anything is validated. An invalid send leaves no
 * file behind. Repeating a `requestId` with the same content returns the send
 * already queued as it is now: if its minute passed while still `pending`, it
 * comes back (and stays) `expired`, never `pending`. With other content
 * (recipient, text, file, mime or file name), `request_id_conflict`, even if
 * it expired, and the new file is not copied either. Only
 * two requests racing with the same new id can leave the loser's file in
 * `outgoing/`, unreferenced.
 */
export async function enqueueSend(
  ctx: CoreDb,
  request: SendRequest,
  context: SendContext
): Promise<Outgoing> {
  const { to, file } = request;
  const aliases = context.aliases ?? {};
  const key = to.toLowerCase();
  const target = to.endsWith('@g.us')
    ? { groupJid: to }
    : { phone: Object.hasOwn(aliases, key) ? aliases[key]! : to };
  const bytes = file === undefined ? undefined : await readFile(file.path);
  return enqueue(
    ctx,
    {
      slug: request.slug,
      requestId: request.requestId,
      ...target,
      text: request.text,
      newChat: request.newChat === true
    },
    file === undefined || bytes === undefined ? undefined : prepareAttachment(context.mediaDir, bytes, file),
    context.now
  );
}

/**
 * Waits for the bot's outcome of a queued send: returns the row once it is no
 * longer `pending` or `sending`, or as it is when the wait runs out (default 90
 * polls, every 2 s). A send expires 60 s after its turn, so the limit is almost
 * never reached.
 */
export async function waitForOutcome(ctx: CoreDb, row: Outgoing, polling: Polling): Promise<Outgoing> {
  const { sleep, intervalMs = 2_000, attempts = 90 } = polling;
  let current = row;
  for (let i = 0; i < attempts && ['pending', 'sending'].includes(current.state); i += 1) {
    await sleep(intervalMs);
    current = (await outgoingStatus(ctx, row.slug, row.request_id)) ?? current;
  }
  return current;
}

export interface EnqueueInput {
  slug: string;
  requestId: string;
  /** Exactly one of the two: phone of an individual chat, or JID of an existing group. */
  phone?: string;
  groupJid?: string;
  text: string;
  newChat?: boolean;
  notBefore?: Date;
  file?: OutgoingFile;
}

export async function enqueueText(ctx: CoreDb, input: EnqueueInput, now: Date): Promise<Outgoing> {
  const { file, ...rest } = input;
  return enqueue(ctx, rest, file === undefined ? undefined : { file, store: () => Promise.resolve() }, now);
}

/**
 * Validates everything, then queues. A `requestId` already queued is compared
 * before the attachment is stored: a repeat or a conflict copies no file. A
 * repeat returns the send as it is at `now`: a `pending` past its minute is
 * expired first, like `outgoingStatus` does.
 */
async function enqueue(
  ctx: CoreDb,
  input: Omit<EnqueueInput, 'file'>,
  attachment: PreparedAttachment | undefined,
  now: Date
): Promise<Outgoing> {
  const { slug, requestId, phone, groupJid, text } = input;
  const notBefore = input.notBefore ?? now;
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(slug)) {
    throw new CoreError('invalid_account', `invalid account: ${slug}`, { account: slug });
  }
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) {
    throw new CoreError(
      'invalid_request_id',
      'request id must be 8-128 letters, digits, hyphens or underscores'
    );
  }
  if ((phone === undefined) === (groupJid === undefined)) {
    throw new CoreError('phone_or_group', 'give exactly one of a phone or a group');
  }
  if (phone !== undefined && !/^\+?[1-9]\d{7,14}$/.test(phone)) {
    throw new CoreError('invalid_phone', 'phone must be complete with country code, no spaces');
  }
  if (groupJid !== undefined && !GROUP_JID.test(groupJid)) {
    throw new CoreError('invalid_group', 'invalid group: use the full JID (…@g.us)');
  }
  // A group is never a first contact: it must already exist in the account.
  if (groupJid !== undefined && input.newChat) {
    throw new CoreError('new_chat_group', 'a group is never a new chat');
  }
  // A file may go without a caption; a text message cannot be empty.
  if ((!text.trim() && attachment === undefined) || text.length > 4096 || text.includes('\0')) {
    throw new CoreError('invalid_text', 'text must have 1 to 4096 characters, without NUL');
  }
  const jid = groupJid ?? `${phone!.replace(/^\+/, '')}@s.whatsapp.net`;
  const chat = await table(ctx, 'wa_chats')
    .where({ slug, jid, is_group: groupJid !== undefined })
    .first();
  if (!chat && !input.newChat) {
    throw new CoreError('chat_not_found', `no such ${groupJid ? 'group' : 'chat'} in account ${slug}`, {
      kind: groupJid ? 'group' : 'chat',
      account: slug
    });
  }
  const file = attachment?.file;
  const queued = () =>
    table(ctx, 'wa_outbox').where({ slug, request_id: requestId }).first() as Promise<Outgoing | undefined>;
  const existing = await queued();
  if (existing === undefined) {
    await attachment?.store();
    await table(ctx, 'wa_outbox')
      .insert({
        slug,
        request_id: requestId,
        chat_jid: jid,
        body: text,
        message_id: randomBytes(16).toString('hex').toUpperCase(),
        created_at: now,
        not_before: notBefore,
        ...(file ?? {}),
        // The minute of grace counts from the assigned turn, not from queueing.
        expires_at: new Date(notBefore.getTime() + 60_000)
      })
      .onConflict(['slug', 'request_id'])
      .ignore();
  }
  const row = (existing ?? (await queued()))!;
  if (
    row.chat_jid !== jid ||
    row.body !== text ||
    row.media_path !== (file?.media_path ?? null) ||
    row.mime !== (file?.mime ?? null) ||
    row.filename !== (file?.filename ?? null)
  ) {
    throw new CoreError(
      'request_id_conflict',
      'request id already exists with another recipient or content; nothing changed'
    );
  }
  return existing === undefined ? row : expireIfDue(ctx, row, now);
}

export const MIN_SEND_GAP_MS = 20_000;
/** Upper bound of the "typing" state before each send. */
export const MAX_TYPING_MS = 15_000;
/**
 * A `sending` or `uncertain` send started less than this ago holds back the
 * account's next claim: the minimum gap between sends plus the typing cap,
 * which is how long a healthy send can take before it becomes `sent`. An
 * `uncertain` one counts because it may have gone out: for the account's pace
 * it is a send, and the 20 s gap only sees `sent`. That includes a `sending`
 * cut short by a crash, which becomes `uncertain` at startup and must keep its
 * hold. A `failed` one does not count: it never went out. No more than 35 s: a
 * send expires 60 s after its turn, so holding for 60 s meant that after a bot
 * crash everything queued always expired; with 35 s, whatever was queued in
 * the 25 s before the interrupted send survives.
 */
const SENDING_HOLD_MS = MIN_SEND_GAP_MS + MAX_TYPING_MS;

/**
 * Step of every dispatcher round, inside its transaction: runs after taking the
 * account's lock and before expiring pending sends. It is the place to cancel
 * sends that should no longer go out.
 * If it throws, the whole round fails and nothing is sent.
 */
export type BeforeDispatch = (trx: Knex.Transaction, slug: string) => Promise<void>;

export interface OutboxDeps extends CoreDb {
  slug: string;
  now: () => Date;
  send: (job: Outgoing) => Promise<WAMessage>;
  archive: (message: WAMessage) => Promise<void>;
  beforeDispatch?: BeforeDispatch;
}

/** Key of the advisory lock that serializes an account's claims. */
export function outboxLockKey(schema: string, slug: string): string {
  return `wa_outbox:${schema}:${slug}`;
}

/**
 * At bot startup, once, before the first dispatch: every `sending` row of the
 * account becomes `uncertain` with the error `interrupted`. All of them, not
 * only the old ones: a single bot per account is supported, and this process
 * has just started and has sent nothing yet, so a `sending` row can only come
 * from a previous process that died mid-send. With a short restart delay the
 * bot is back within seconds; filtering by age would leave that common case
 * stuck in `sending` forever. Never back to `pending`: the send may have gone
 * out, and retrying could deliver it twice.
 * Under the same account lock as `dispatchNext`.
 */
export async function markInterruptedSendsUncertain(ctx: CoreDb, slug: string): Promise<void> {
  await ctx.db.transaction(async trx => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [outboxLockKey(ctx.schema, slug)]);
    await table({ db: trx, schema: ctx.schema }, 'wa_outbox')
      .where({ slug, state: 'sending' })
      .update({
        state: 'uncertain',
        error: new CoreError('interrupted', 'the bot restarted during the send; outcome uncertain').stored
      });
  });
}

/** Persist `sending` BEFORE touching the network. Neither a crash nor a timeout allows a retry. */
export async function dispatchNext({
  db,
  schema,
  slug,
  now,
  send,
  archive,
  beforeDispatch
}: OutboxDeps): Promise<void> {
  const outbox = () => table({ db, schema }, 'wa_outbox');
  const job = await db.transaction(async trx => {
    const trxOutbox = () => table({ db: trx, schema }, 'wa_outbox');
    // One claim per account at a time: otherwise two dispatchers read the same gap and both send.
    // First statement: the hook and the expiry also run under the lock.
    // The key includes the schema: two installations in the same database do not block each other.
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [outboxLockKey(schema, slug)]);
    await beforeDispatch?.(trx, slug);
    await trxOutbox()
      .where({ slug, state: 'pending' })
      .where('expires_at', '<=', now())
      .update({ state: 'expired' });
    // A send in flight, or one that ended uncertain (it may have gone out, maybe
    // seconds ago), has no `sent_at`: the gap check cannot see it.
    const inFlight = await trxOutbox()
      .where({ slug })
      .whereIn('state', ['sending', 'uncertain'])
      .where('started_at', '>', new Date(now().getTime() - SENDING_HOLD_MS))
      .first();
    if (inFlight) {
      return undefined;
    }
    // Account-wide gap: never two sends less than 20 s apart, whoever queued them.
    // Typing is added afterwards, so the real gap is even larger.
    const last = await trxOutbox().where({ slug, state: 'sent' }).max({ at: 'sent_at' }).first();
    if (last?.at && now().getTime() - new Date(last.at).getTime() < MIN_SEND_GAP_MS) {
      return undefined;
    }
    const row = (await trxOutbox()
      .where({ slug, state: 'pending' })
      .where('expires_at', '>', now())
      .where('not_before', '<=', now())
      .orderBy('not_before')
      .orderBy('created_at')
      .forUpdate()
      .skipLocked()
      .first()) as Outgoing | undefined;
    if (!row) {
      return undefined;
    }
    await trxOutbox()
      .where({ slug, request_id: row.request_id })
      .update({ state: 'sending', started_at: now() });
    return row;
  });
  if (!job) {
    return;
  }
  const key = { slug, request_id: job.request_id };
  let message: WAMessage;
  try {
    message = await send(job);
  } catch (error) {
    await outbox()
      .where(key)
      .update({ state: isNotSent(error) ? 'failed' : 'uncertain', error: storedErrorText(error) });
    return;
  }
  await outbox().where(key).update({ state: 'sent', sent_at: now() });
  try {
    await archive(message);
  } catch (error) {
    await outbox()
      .where(key)
      .update({
        error: new CoreError('archive_failed', 'sent, but archiving failed', {
          detail: storedErrorText(error)
        }).stored
      });
  }
}

/** Content for Baileys: text, or a file with the text as caption. Never outside the media folder.
 *  An unusable attachment throws a "not sent" error (`isNotSent`): the network was not touched yet. */
export function outgoingContent(job: Outgoing, root: string): AnyMessageContent {
  if (!job.media_path) {
    return { text: job.body };
  }
  const path = realInside(root, job.media_path);
  if (job.mime?.startsWith('image/')) {
    return { image: { url: path }, ...(job.body ? { caption: job.body } : {}) };
  }
  return {
    document: { url: path },
    mimetype: job.mime ?? 'application/octet-stream',
    fileName: job.filename ?? basename(job.media_path),
    ...(job.body ? { caption: job.body } : {})
  };
}

const outsideMedia = () => new CoreError('attachment_outside_media', 'attachment outside the media folder');

/**
 * The attachment's real path, only if it stays inside the media folder. Both
 * sides are compared with `realpath`: a symlink pointing outside does not pass,
 * one pointing inside does, and the root may itself be a symlink. The trailing
 * separator keeps a sibling with the same prefix (`media-other`) from counting
 * as inside.
 */
function realInside(root: string, mediaPath: string): string {
  if (!resolve(root, mediaPath).startsWith(`${resolve(root)}${sep}`)) {
    throw outsideMedia();
  }
  let realRoot: string;
  let realPath: string;
  try {
    realRoot = realpathSync(root);
    realPath = realpathSync(resolve(root, mediaPath));
  } catch {
    throw new CoreError('attachment_missing', 'attachment not found in the media folder');
  }
  if (!realPath.startsWith(`${realRoot}${sep}`)) {
    throw outsideMedia();
  }
  // A directory used to pass and fail after typing, as uncertain.
  if (!statSync(realPath).isFile()) {
    throw new CoreError('attachment_not_file', 'attachment is not a regular file');
  }
  return realPath;
}

/** How long a person takes to type the message: between 3 and 15 seconds. */
export function typingMs(text: string): number {
  return Math.min(MAX_TYPING_MS, 3_000 + text.length * 50);
}
