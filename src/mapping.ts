/**
 * Baileys event → `wa_messages` row. **Everything here is pure**: no socket, no
 * database, no filesystem. This is the risky logic of the gateway (unwrapping
 * nested messages, type detection, timestamp normalization, message direction),
 * which is why it lives apart from the event wiring, which is I/O.
 */
import type { proto } from 'baileys';

/**
 * Wrappers WhatsApp puts around the real content. Unwrapping them is
 * **critical**: a PDF with a caption arrives as
 * `documentWithCaptionMessage.message.documentMessage`, and without unwrapping
 * the detected type would be `documentWithCaptionMessage`, that is, `unknown`,
 * with no filename and no media.
 */
const WRAPPER_KEYS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
  'deviceSentMessage'
] as const;

type WrapperKey = (typeof WRAPPER_KEYS)[number];

/** Maximum nesting tolerated. An ephemeral wrapping a view-once is 2; the cap
 *  keeps an odd proto from hanging the loop. */
const MAX_UNWRAP_DEPTH = 8;

export interface Unwrapped {
  content: proto.IMessage | null;
  /** The wrappers crossed, outermost first. */
  wrappers: WrapperKey[];
}

export function unwrapMessage(message: proto.IMessage | null | undefined): Unwrapped {
  const wrappers: WrapperKey[] = [];
  let content: proto.IMessage | null = message ?? null;

  while (content && wrappers.length < MAX_UNWRAP_DEPTH) {
    const inner: proto.IMessage | null = content;
    const key = WRAPPER_KEYS.find(k => inner[k]?.message);
    if (!key) {
      break;
    }
    wrappers.push(key);
    content = inner[key]?.message ?? null;
  }

  return { content, wrappers };
}

/** Metadata that travels with the content and is not "the message". */
const NON_CONTENT_KEYS = new Set([
  'messageContextInfo',
  'senderKeyDistributionMessage',
  'deviceListMetadata',
  'deviceListMetadataVersion'
]);

/** The first key with a value that is not metadata. Baileys does not say which
 *  one is the content: it has to be inferred from the single populated field of
 *  the oneof. */
export function contentKey(content: proto.IMessage | null | undefined): string | null {
  if (!content) {
    return null;
  }
  const entry = Object.entries(content).find(
    ([key, value]) => value !== null && value !== undefined && !NON_CONTENT_KEYS.has(key)
  );
  return entry ? entry[0] : null;
}

export type MessageKind =
  | 'text'
  | 'image'
  | 'video'
  | 'audio'
  | 'document'
  | 'sticker'
  | 'location'
  | 'contact'
  | 'poll'
  | 'unknown';

const KIND_BY_KEY: Record<string, MessageKind> = {
  conversation: 'text',
  extendedTextMessage: 'text',
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
  ptvMessage: 'video',
  documentMessage: 'document',
  stickerMessage: 'sticker',
  locationMessage: 'location',
  liveLocationMessage: 'location',
  contactMessage: 'contact',
  contactsArrayMessage: 'contact',
  pollCreationMessage: 'poll',
  pollCreationMessageV2: 'poll',
  pollCreationMessageV3: 'poll'
};

export function messageKind(key: string | null): MessageKind {
  return (key === null ? undefined : KIND_BY_KEY[key]) ?? 'unknown';
}

/** Keys with downloadable media. `sticker` is included: it is a file like any
 *  other and costs the same to download. */
const MEDIA_KEYS = new Set([
  'imageMessage',
  'videoMessage',
  'ptvMessage',
  'audioMessage',
  'documentMessage',
  'stickerMessage'
]);

export interface MediaInfo {
  mime: string | null;
  /** Only documents carry a name; the rest are named by id + extension. */
  filename: string | null;
  size: number | null;
}

interface MediaLike {
  mimetype?: string | null;
  fileName?: string | null;
  fileLength?: unknown;
  caption?: string | null;
}

function mediaContent(content: proto.IMessage, key: string): MediaLike | null {
  if (!MEDIA_KEYS.has(key)) {
    return null;
  }
  const value = (content as Record<string, unknown>)[key];
  return typeof value === 'object' && value !== null ? (value as MediaLike) : null;
}

export function mediaInfo(content: proto.IMessage | null, key: string | null): MediaInfo | null {
  if (!content || key === null) {
    return null;
  }
  const media = mediaContent(content, key);
  if (!media) {
    return null;
  }
  return {
    mime: media.mimetype ?? null,
    filename: media.fileName ?? null,
    size: longToNumber(media.fileLength)
  };
}

/**
 * `fileLength` and `messageTimestamp` arrive as a `Long` (`{low, high, unsigned}`
 * from long.js), as a number or, after a JSON round trip, as a string. Blindly
 * casting to number would give `NaN` in the first case and a 1970 date in the row.
 */
export function longToNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const long = value as { toNumber?: unknown; low?: unknown; high?: unknown; unsigned?: unknown };
  if (typeof long.toNumber === 'function') {
    const parsed: unknown = (long.toNumber as () => unknown)();
    return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof long.low === 'number' && typeof long.high === 'number') {
    const high = long.unsigned === true ? long.high >>> 0 : long.high;
    return high * 2 ** 32 + (long.low >>> 0);
  }
  return null;
}

/** Epoch seconds → `Date`. `null` if the timestamp is unusable: better to drop
 *  the message than to archive it dated 1970 in the middle of the history. */
export function messageTimestamp(value: unknown): Date | null {
  const seconds = longToNumber(value);
  if (seconds === null || seconds <= 0) {
    return null;
  }
  return new Date(seconds * 1000);
}

export function isGroupJid(jid: string): boolean {
  return jid.endsWith('@g.us');
}

export function isLidJid(jid: string): boolean {
  return jid.endsWith('@lid');
}

/** `15550100001:12@s.whatsapp.net` → `15550100001@s.whatsapp.net`. The device
 *  suffix would split one contact's history by every phone or desktop they
 *  write from. */
export function normalizeJid(jid: string): string {
  return jid.replace(/:\d+@/, '@');
}

/** Only phone JIDs have a phone. The digits of a `@lid` are an internal
 *  WhatsApp identifier: storing them as a phone would invent a number that does
 *  not exist. */
export function jidPhone(jid: string): string | null {
  const match = /^(\d+)@(s\.whatsapp\.net|c\.us)$/.exec(normalizeJid(jid));
  return match ? (match[1] ?? null) : null;
}

/** Who wrote it. In a group, the participant; in an incoming one-to-one chat,
 *  the chat itself; if we sent it, there is no sender to store. */
export function senderJid(key: proto.IMessageKey, chatJid: string): string | null {
  if (key.fromMe === true) {
    return null;
  }
  if (isGroupJid(chatJid)) {
    return key.participant ? normalizeJid(key.participant) : null;
  }
  return chatJid;
}

/** What the core writes to `wa_messages.media_status`. */
export type MediaStatus = 'pending' | 'downloaded' | 'failed_permanent' | 'failed_retryable';

export interface MessageRow {
  slug: string;
  chat_jid: string;
  id: string;
  from_me: boolean;
  sender_jid: string | null;
  sender_name: string | null;
  ts: Date;
  type: MessageKind;
  body: string | null;
  mime: string | null;
  filename: string | null;
  size: number | null;
  media_status: MediaStatus | null;
  /** Id of the message this row corrects. Only edits carry it. */
  edits: string | null;
  raw: string;
}

export type SkipReason =
  | 'no_key'
  | 'no_timestamp'
  | 'status_broadcast'
  | 'no_content'
  | 'reaction'
  | 'poll_update'
  | 'protocol';

export type Mapped =
  | { kind: 'message'; row: MessageRow }
  /** Edit: a new row, plus `edited_at` on the original. */
  | { kind: 'edit'; row: MessageRow; targetId: string }
  | { kind: 'revoke'; targetId: string }
  /** A type we cannot read: the row is stored anyway (the `raw` is kept) and
   *  an `unknown_type` event is logged in `wa_events` so the gap is visible. */
  | { kind: 'unknown'; row: MessageRow; typeKey: string | null }
  | { kind: 'skipped'; reason: SkipReason };

/** `proto.Message.ProtocolMessage.Type`, by value rather than import: keeping
 *  this module free of `baileys` at runtime lets its tests run without loading
 *  the 4 MB proto. */
const PROTOCOL_REVOKE = 0;
const PROTOCOL_MESSAGE_EDIT = 14;

const REACTION_KEYS = new Set(['reactionMessage', 'encReactionMessage']);
const POLL_UPDATE_KEYS = new Set(['pollUpdateMessage', 'pollUpdateMessageV2', 'pollUpdateMessageV3']);

function textBody(content: proto.IMessage, key: string): string | null {
  const raw = ((): string | null | undefined => {
    switch (key) {
      case 'conversation':
        return content.conversation;
      case 'extendedTextMessage':
        return content.extendedTextMessage?.text;
      case 'locationMessage':
        return content.locationMessage?.name ?? content.locationMessage?.address;
      case 'liveLocationMessage':
        return content.liveLocationMessage?.caption;
      case 'contactMessage':
        return content.contactMessage?.displayName;
      case 'pollCreationMessage':
        return content.pollCreationMessage?.name;
      case 'pollCreationMessageV2':
        return content.pollCreationMessageV2?.name;
      case 'pollCreationMessageV3':
        return content.pollCreationMessageV3?.name;
      default:
        return mediaContent(content, key)?.caption;
    }
  })();
  const text = raw?.trim();
  return text ? text : null;
}

/**
 * The `raw` cannot be stored with a plain `JSON.stringify`. Baileys protos carry
 * binary fields (`mediaKey`, `fileEncSha256`, `directPath`...) as
 * `Uint8Array`/`Buffer`, and JSON flattens them to `{"0":12,"1":34,...}` or to
 * `{type:"Buffer",data:[...]}`. The first is irreversible, and in both cases the
 * `raw` can no longer be used to retry the download after a restart.
 *
 * They are tagged explicitly as base64 and revived when the media is downloaded.
 */
const BYTES_TAG = '__bytes__';

export function encodeBytes(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { [BYTES_TAG]: Buffer.from(value).toString('base64') };
  }
  if (Array.isArray(value)) {
    return value.map(encodeBytes);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encodeBytes(item)]));
  }
  return value;
}

export function decodeBytes(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(decodeBytes);
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const tagged = (value as Record<string, unknown>)[BYTES_TAG];
  if (typeof tagged === 'string') {
    return Buffer.from(tagged, 'base64');
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeBytes(item)]));
}

export interface MapContext {
  slug: string;
  /** The phone JID, already resolved (the LID is resolved earlier, with the socket). */
  chatJid: string;
}

interface MinimalMessage {
  key: proto.IMessageKey;
  message?: proto.IMessage | null;
  messageTimestamp?: unknown;
  pushName?: string | null;
}

function buildRow(
  msg: MinimalMessage,
  ctx: MapContext,
  content: proto.IMessage,
  key: string | null,
  ts: Date
): MessageRow {
  const kind = messageKind(key);
  const media = mediaInfo(content, key);
  return {
    slug: ctx.slug,
    chat_jid: ctx.chatJid,
    id: msg.key.id ?? '',
    from_me: msg.key.fromMe === true,
    sender_jid: senderJid(msg.key, ctx.chatJid),
    sender_name: msg.pushName ?? null,
    ts,
    type: kind,
    body: key === null ? null : textBody(content, key),
    mime: media?.mime ?? null,
    filename: media?.filename ?? null,
    size: media?.size ?? null,
    // Ingest is not download: the row goes in `pending` and the drainer downloads it later.
    media_status: media ? 'pending' : null,
    edits: null,
    raw: JSON.stringify(encodeBytes(msg))
  };
}

/**
 * The heart of the gateway. Takes the raw Baileys message and the already
 * resolved chat, and returns what to do with it. It writes nothing: deciding and
 * writing are different things, and only the first can be tested thoroughly.
 */
export function mapMessage(msg: MinimalMessage, ctx: MapContext): Mapped {
  if (!msg.key.id || !msg.key.remoteJid) {
    return { kind: 'skipped', reason: 'no_key' };
  }
  if (msg.key.remoteJid === 'status@broadcast') {
    return { kind: 'skipped', reason: 'status_broadcast' };
  }

  const ts = messageTimestamp(msg.messageTimestamp);
  if (!ts) {
    return { kind: 'skipped', reason: 'no_timestamp' };
  }

  const { content } = unwrapMessage(msg.message);
  const key = contentKey(content);
  if (!content || key === null) {
    return { kind: 'skipped', reason: 'no_content' };
  }

  // On purpose, not an omission: reactions and poll updates are not stored.
  // They are noise for anyone searching the archive.
  if (REACTION_KEYS.has(key)) {
    return { kind: 'skipped', reason: 'reaction' };
  }
  if (POLL_UPDATE_KEYS.has(key)) {
    return { kind: 'skipped', reason: 'poll_update' };
  }

  if (key === 'protocolMessage') {
    const protocolMsg = content.protocolMessage;
    const targetId = protocolMsg?.key?.id ?? null;
    if (!targetId) {
      return { kind: 'skipped', reason: 'protocol' };
    }
    if (protocolMsg?.type === PROTOCOL_REVOKE) {
      return { kind: 'revoke', targetId };
    }
    if (protocolMsg?.type === PROTOCOL_MESSAGE_EDIT && protocolMsg.editedMessage) {
      // An edit is a new row pointing at the original: a corrected price cannot
      // keep showing the old text as current.
      const edited = unwrapMessage(protocolMsg.editedMessage);
      const editedKey = contentKey(edited.content);
      if (!edited.content || editedKey === null) {
        return { kind: 'skipped', reason: 'protocol' };
      }
      return {
        kind: 'edit',
        row: { ...buildRow(msg, ctx, edited.content, editedKey, ts), edits: targetId },
        targetId
      };
    }
    // Ephemeral settings, app-state key rotation, etc.
    return { kind: 'skipped', reason: 'protocol' };
  }

  const row = buildRow(msg, ctx, content, key, ts);
  if (row.type === 'unknown') {
    return { kind: 'unknown', row, typeKey: key };
  }
  return { kind: 'message', row };
}

/**
 * Resolves the chat JID: a `@lid` is translated to the phone JID so one
 * contact's history is not split into two chats. The socket does the lookup
 * (`signalRepository.lidMapping.getPNForLID`); here it is injected as a function
 * so the logic can be tested without a socket.
 */
export async function resolveChatJid(
  rawJid: string,
  lookup: (lid: string) => Promise<string | null>
): Promise<{ jid: string; lid: string | null }> {
  if (!isLidJid(rawJid)) {
    return { jid: normalizeJid(rawJid), lid: null };
  }
  const lid = normalizeJid(rawJid);
  try {
    const pn = await lookup(rawJid);
    // No mapping yet: store it keyed by the LID. The lesser evil, since losing
    // the message would be worse. Note the PK includes `chat_jid`, so if the
    // mapping arrives later the copy under the LID stays as a duplicate.
    return pn ? { jid: normalizeJid(pn), lid } : { jid: lid, lid };
  } catch {
    return { jid: lid, lid };
  }
}
