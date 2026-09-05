import { describe, it, expect } from 'vitest';
import type { proto } from 'baileys';
import {
  unwrapMessage,
  contentKey,
  messageKind,
  mediaInfo,
  longToNumber,
  messageTimestamp,
  isGroupJid,
  isLidJid,
  normalizeJid,
  jidPhone,
  senderJid,
  mapMessage,
  resolveChatJid,
  encodeBytes,
  decodeBytes
} from './mapping.ts';

const CTX = { slug: 'acc1', chatJid: '15550100001@s.whatsapp.net' };
const LID = '4321@lid';
const GROUP = '15550100009-1@g.us';
/** 2025-09-04T15:33:20Z in epoch seconds. */
const EPOCH = Date.UTC(2025, 8, 4, 15, 33, 20) / 1000;

/** A long.js `Long` as Baileys delivers it: without `toNumber` once the object
 *  went through JSON, with `toNumber` when it is the live object. */
function long(value: number, withToNumber = false): unknown {
  const high = Math.floor(value / 2 ** 32);
  const low = value % 2 ** 32;
  return withToNumber
    ? { low, high, unsigned: false, toNumber: () => value }
    : { low, high, unsigned: false };
}

function msg(overrides: Record<string, unknown> = {}): {
  key: proto.IMessageKey;
  message?: proto.IMessage | null;
  messageTimestamp?: unknown;
  pushName?: string | null;
} {
  return {
    key: { id: 'MSG1', remoteJid: '15550100001@s.whatsapp.net', fromMe: false },
    messageTimestamp: EPOCH,
    pushName: 'Alice Example',
    message: { conversation: 'hello' },
    ...overrides
  } as {
    key: proto.IMessageKey;
    message?: proto.IMessage | null;
    messageTimestamp?: unknown;
    pushName?: string | null;
  };
}

describe('unwrapMessage', () => {
  it('returns the content as is when there is no wrapper', () => {
    const content = { conversation: 'hello' };
    expect(unwrapMessage(content)).toEqual({ content, wrappers: [] });
  });

  it('unwraps documentWithCaptionMessage: a PDF with a caption', () => {
    const document = {
      documentMessage: {
        mimetype: 'application/pdf',
        fileName: 'party.pdf',
        caption: 'here is the quote'
      }
    };
    const result = unwrapMessage({ documentWithCaptionMessage: { message: document } });
    expect(result.wrappers).toEqual(['documentWithCaptionMessage']);
    expect(result.content).toEqual(document);
  });

  it('unwraps ephemeral messages', () => {
    const result = unwrapMessage({ ephemeralMessage: { message: { conversation: 'vanishes' } } });
    expect(result.wrappers).toEqual(['ephemeralMessage']);
    expect(result.content).toEqual({ conversation: 'vanishes' });
  });

  it('unwraps view-once v2', () => {
    const result = unwrapMessage({
      viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg' } } }
    });
    expect(result.wrappers).toEqual(['viewOnceMessageV2']);
    expect(contentKey(result.content)).toBe('imageMessage');
  });

  it('unwraps nested wrappers: ephemeral → documentWithCaption → document', () => {
    const result = unwrapMessage({
      ephemeralMessage: {
        message: {
          documentWithCaptionMessage: {
            message: { documentMessage: { fileName: 'quote.pdf' } }
          }
        }
      }
    });
    expect(result.wrappers).toEqual(['ephemeralMessage', 'documentWithCaptionMessage']);
    expect(contentKey(result.content)).toBe('documentMessage');
  });

  it('tolerates null and empty wrappers', () => {
    expect(unwrapMessage(null)).toEqual({ content: null, wrappers: [] });
    expect(unwrapMessage({ ephemeralMessage: {} }).content).toEqual({ ephemeralMessage: {} });
  });

  it('stops pathological nesting at the cap', () => {
    let nested: proto.IMessage = { conversation: 'bottom' };
    for (let i = 0; i < 20; i += 1) {
      nested = { ephemeralMessage: { message: nested } };
    }
    expect(unwrapMessage(nested).wrappers).toHaveLength(8);
  });
});

describe('contentKey', () => {
  it('ignores messageContextInfo, which travels with almost every message', () => {
    expect(contentKey({ messageContextInfo: { deviceListMetadataVersion: 2 }, conversation: 'hello' })).toBe(
      'conversation'
    );
  });

  it('ignores keys with a null value', () => {
    expect(contentKey({ conversation: null, imageMessage: { mimetype: 'image/jpeg' } })).toBe('imageMessage');
  });

  it('returns null without content', () => {
    expect(contentKey(null)).toBeNull();
    expect(contentKey({ messageContextInfo: {} })).toBeNull();
  });
});

describe('messageKind', () => {
  it.each([
    ['conversation', 'text'],
    ['extendedTextMessage', 'text'],
    ['imageMessage', 'image'],
    ['videoMessage', 'video'],
    ['ptvMessage', 'video'],
    ['audioMessage', 'audio'],
    ['documentMessage', 'document'],
    ['stickerMessage', 'sticker'],
    ['locationMessage', 'location'],
    ['contactMessage', 'contact'],
    ['pollCreationMessageV3', 'poll']
  ])('%s → %s', (key, kind) => {
    expect(messageKind(key)).toBe(kind);
  });

  it('what we do not know is unknown, not a crash', () => {
    expect(messageKind('interactiveResponseMessage')).toBe('unknown');
    expect(messageKind(null)).toBe('unknown');
  });
});

describe('mediaInfo', () => {
  it('takes mime, name and size from a document', () => {
    const content = {
      documentMessage: { mimetype: 'application/pdf', fileName: 'party.pdf', fileLength: long(204800) }
    } as proto.IMessage;
    expect(mediaInfo(content, 'documentMessage')).toEqual({
      mime: 'application/pdf',
      filename: 'party.pdf',
      size: 204800
    });
  });

  it('an image carries no filename', () => {
    expect(
      mediaInfo({ imageMessage: { mimetype: 'image/jpeg', fileLength: 12345 } }, 'imageMessage')
    ).toEqual({
      mime: 'image/jpeg',
      filename: null,
      size: 12345
    });
  });

  it('a text has no media', () => {
    expect(mediaInfo({ conversation: 'hello' }, 'conversation')).toBeNull();
    expect(mediaInfo(null, null)).toBeNull();
  });
});

describe('longToNumber', () => {
  it('accepts a number, a string, a Long with toNumber and a bare Long', () => {
    expect(longToNumber(42)).toBe(42);
    expect(longToNumber('42')).toBe(42);
    expect(longToNumber(long(EPOCH, true))).toBe(EPOCH);
    expect(longToNumber(long(EPOCH))).toBe(EPOCH);
  });

  it('returns null instead of NaN for what is not a number', () => {
    expect(longToNumber(undefined)).toBeNull();
    expect(longToNumber(null)).toBeNull();
    expect(longToNumber('hello')).toBeNull();
    expect(longToNumber({})).toBeNull();
    expect(longToNumber(Number.NaN)).toBeNull();
    expect(longToNumber({ toNumber: () => 'x' })).toBeNull();
  });

  it('handles an unsigned Long over 32 bits', () => {
    expect(longToNumber({ low: 0, high: 1, unsigned: true })).toBe(2 ** 32);
  });
});

describe('messageTimestamp', () => {
  it('turns epoch seconds into a Date', () => {
    expect(messageTimestamp(EPOCH)?.toISOString()).toBe('2025-09-04T15:33:20.000Z');
  });

  it('an unusable timestamp is null, not 1970', () => {
    expect(messageTimestamp(0)).toBeNull();
    expect(messageTimestamp(undefined)).toBeNull();
    expect(messageTimestamp(-5)).toBeNull();
  });
});

describe('jids', () => {
  it('tells a group, a lid and a phone apart', () => {
    expect(isGroupJid(GROUP)).toBe(true);
    expect(isLidJid(LID)).toBe(true);
    expect(isLidJid('15550100001@s.whatsapp.net')).toBe(false);
  });

  it('normalizes the device suffix', () => {
    expect(normalizeJid('15550100001:12@s.whatsapp.net')).toBe('15550100001@s.whatsapp.net');
    expect(normalizeJid('15550100001@s.whatsapp.net')).toBe('15550100001@s.whatsapp.net');
  });

  it('only phone JIDs have a phone', () => {
    expect(jidPhone('15550100001@s.whatsapp.net')).toBe('15550100001');
    expect(jidPhone('15550100001:3@s.whatsapp.net')).toBe('15550100001');
    expect(jidPhone(LID)).toBeNull();
    expect(jidPhone(GROUP)).toBeNull();
  });

  it('the sender is the participant in a group and the chat in a one-to-one chat', () => {
    expect(senderJid({ fromMe: false, participant: '15550100002:4@s.whatsapp.net' }, GROUP)).toBe(
      '15550100002@s.whatsapp.net'
    );
    expect(senderJid({ fromMe: false }, CTX.chatJid)).toBe(CTX.chatJid);
    expect(senderJid({ fromMe: true }, CTX.chatJid)).toBeNull();
    expect(senderJid({ fromMe: false }, GROUP)).toBeNull();
  });
});

describe('mapMessage', () => {
  it('maps an incoming text to a row', () => {
    const result = mapMessage(msg(), CTX);
    expect(result.kind).toBe('message');
    if (result.kind !== 'message') {
      return;
    }
    expect(result.row).toMatchObject({
      slug: 'acc1',
      chat_jid: CTX.chatJid,
      id: 'MSG1',
      from_me: false,
      sender_jid: CTX.chatJid,
      sender_name: 'Alice Example',
      type: 'text',
      body: 'hello',
      media_status: null
    });
    expect(result.row.ts.toISOString()).toBe('2025-09-04T15:33:20.000Z');
  });

  it('a PDF with a caption becomes a document pending download, with its filename', () => {
    const result = mapMessage(
      msg({
        message: {
          documentWithCaptionMessage: {
            message: {
              documentMessage: {
                mimetype: 'application/pdf',
                fileName: 'party plan.pdf',
                fileLength: long(204800),
                caption: 'here is the quote'
              }
            }
          }
        }
      }),
      CTX
    );
    expect(result.kind).toBe('message');
    if (result.kind !== 'message') {
      return;
    }
    expect(result.row).toMatchObject({
      type: 'document',
      body: 'here is the quote',
      filename: 'party plan.pdf',
      mime: 'application/pdf',
      size: 204800,
      media_status: 'pending'
    });
  });

  it('a PDF without a caption has a null body, which is why the index includes the filename', () => {
    const result = mapMessage(
      msg({ message: { documentMessage: { mimetype: 'application/pdf', fileName: 'party.pdf' } } }),
      CTX
    );
    expect(result.kind).toBe('message');
    if (result.kind !== 'message') {
      return;
    }
    expect(result.row.body).toBeNull();
    expect(result.row.filename).toBe('party.pdf');
  });

  it('stores the whole raw', () => {
    const result = mapMessage(msg(), CTX);
    if (result.kind !== 'message') {
      throw new Error('expected a message');
    }
    expect(JSON.parse(result.row.raw)).toMatchObject({ key: { id: 'MSG1' } });
  });

  it('the raw keeps the binary fields: without them a download cannot be retried', () => {
    const mediaKey = Uint8Array.from([1, 2, 250, 0, 255]);
    const result = mapMessage(
      msg({ message: { imageMessage: { mimetype: 'image/jpeg', mediaKey, directPath: '/v/x' } } }),
      CTX
    );
    if (result.kind !== 'message') {
      throw new Error('expected a message');
    }
    const revived = decodeBytes(JSON.parse(result.row.raw)) as {
      message: { imageMessage: { mediaKey: Uint8Array; directPath: string } };
    };
    expect(Buffer.from(revived.message.imageMessage.mediaKey)).toEqual(Buffer.from(mediaKey));
    expect(revived.message.imageMessage.directPath).toBe('/v/x');
  });

  it.each([
    ['no id', msg({ key: { remoteJid: CTX.chatJid, fromMe: false } }), 'no_key'],
    ['status', msg({ key: { id: 'X', remoteJid: 'status@broadcast', fromMe: false } }), 'status_broadcast'],
    ['no timestamp', msg({ messageTimestamp: undefined }), 'no_timestamp'],
    ['no content', msg({ message: null }), 'no_content'],
    ['reaction', msg({ message: { reactionMessage: { text: '👍' } } }), 'reaction'],
    ['poll update', msg({ message: { pollUpdateMessage: {} } }), 'poll_update']
  ])('skips %s', (_label, input, reason) => {
    expect(mapMessage(input, CTX)).toEqual({ kind: 'skipped', reason });
  });

  it('an unknown type still stores the row, and flags the gap', () => {
    const result = mapMessage(msg({ message: { interactiveResponseMessage: { body: {} } } }), CTX);
    expect(result.kind).toBe('unknown');
    if (result.kind !== 'unknown') {
      return;
    }
    expect(result.typeKey).toBe('interactiveResponseMessage');
    expect(result.row.type).toBe('unknown');
    expect(result.row.body).toBeNull();
  });

  it('a revoke returns the id of the deleted message', () => {
    const result = mapMessage(msg({ message: { protocolMessage: { type: 0, key: { id: 'OLD' } } } }), CTX);
    expect(result).toEqual({ kind: 'revoke', targetId: 'OLD' });
  });

  it('an edit returns a new row plus the id of the original', () => {
    const result = mapMessage(
      msg({
        key: { id: 'EDIT1', remoteJid: CTX.chatJid, fromMe: false },
        message: {
          protocolMessage: {
            type: 14,
            key: { id: 'OLD' },
            editedMessage: { conversation: 'it is 1200, not 1000' }
          }
        }
      }),
      CTX
    );
    expect(result.kind).toBe('edit');
    if (result.kind !== 'edit') {
      return;
    }
    expect(result.targetId).toBe('OLD');
    expect(result.row.id).toBe('EDIT1');
    expect(result.row.body).toBe('it is 1200, not 1000');
    expect(result.row.edits).toBe('OLD');
  });

  it('an edit wrapped in editedMessage ends up in the same place', () => {
    const result = mapMessage(
      msg({
        message: {
          editedMessage: {
            message: {
              protocolMessage: {
                type: 14,
                key: { id: 'OLD' },
                editedMessage: { conversation: 'corrected' }
              }
            }
          }
        }
      }),
      CTX
    );
    expect(result.kind).toBe('edit');
  });

  it.each([
    ['a protocol message without key', { protocolMessage: { type: 14 } }],
    ['a settings protocol message', { protocolMessage: { type: 3, key: { id: 'X' } } }],
    ['an edit without content', { protocolMessage: { type: 14, key: { id: 'X' }, editedMessage: {} } }]
  ])('skips %s', (_label, message) => {
    expect(mapMessage(msg({ message }), CTX)).toEqual({ kind: 'skipped', reason: 'protocol' });
  });

  it('our own message has no sender', () => {
    const result = mapMessage(msg({ key: { id: 'M', remoteJid: CTX.chatJid, fromMe: true } }), CTX);
    if (result.kind !== 'message') {
      throw new Error('expected a message');
    }
    expect(result.row.from_me).toBe(true);
    expect(result.row.sender_jid).toBeNull();
  });

  it.each([
    ['extendedTextMessage', { extendedTextMessage: { text: 'formatted' } }, 'text', 'formatted'],
    ['liveLocationMessage', { liveLocationMessage: { caption: 'on my way' } }, 'location', 'on my way'],
    ['contactMessage', { contactMessage: { displayName: 'Bob Example' } }, 'contact', 'Bob Example'],
    ['pollCreationMessage', { pollCreationMessage: { name: 'Which day?' } }, 'poll', 'Which day?'],
    ['pollCreationMessageV2', { pollCreationMessageV2: { name: 'Which day v2?' } }, 'poll', 'Which day v2?'],
    ['pollCreationMessageV3', { pollCreationMessageV3: { name: 'Which day v3?' } }, 'poll', 'Which day v3?'],
    [
      'imageMessage with a caption',
      { imageMessage: { mimetype: 'image/jpeg', caption: 'look at the room' } },
      'image',
      'look at the room'
    ],
    ['audio with nothing to read', { audioMessage: { mimetype: 'audio/ogg' } }, 'audio', null]
  ])('extracts the body of %s', (_label, message, type, body) => {
    const result = mapMessage(msg({ message }), CTX);
    if (result.kind !== 'message') {
      throw new Error('expected a message');
    }
    expect(result.row.type).toBe(type);
    expect(result.row.body).toBe(body);
  });

  it('a blank body is null, not an empty string', () => {
    const result = mapMessage(msg({ message: { conversation: '   ' } }), CTX);
    if (result.kind !== 'message') {
      throw new Error('expected a message');
    }
    expect(result.row.body).toBeNull();
  });

  it('a location leaves something searchable in the body', () => {
    const result = mapMessage(
      msg({ message: { locationMessage: { name: 'Example Hall', address: '1 Example Street' } } }),
      CTX
    );
    if (result.kind !== 'message') {
      throw new Error('expected a message');
    }
    expect(result.row).toMatchObject({ type: 'location', body: 'Example Hall' });
  });
});

describe('encodeBytes / decodeBytes', () => {
  it('round-trip without losing bytes', () => {
    const original = { a: Uint8Array.from([0, 1, 255]), b: [Buffer.from('hello')], c: 'text', d: 3, e: null };
    const round = decodeBytes(JSON.parse(JSON.stringify(encodeBytes(original)))) as typeof original;
    expect(Buffer.from(round.a)).toEqual(Buffer.from(original.a));
    expect(Buffer.from(round.b[0]!)).toEqual(Buffer.from('hello'));
    expect(round.c).toBe('text');
    expect(round.d).toBe(3);
    expect(round.e).toBeNull();
  });

  it('leave what is not binary alone', () => {
    expect(encodeBytes({ x: [1, 'a', null] })).toEqual({ x: [1, 'a', null] });
    expect(decodeBytes({ x: [1, 'a', null] })).toEqual({ x: [1, 'a', null] });
  });
});

describe('resolveChatJid', () => {
  const fail = (): Promise<string | null> => Promise.reject(new Error('should not be looked up'));

  it('a phone JID does not look up the mapping', async () => {
    expect(await resolveChatJid('15550100001:4@s.whatsapp.net', fail)).toEqual({
      jid: '15550100001@s.whatsapp.net',
      lid: null
    });
  });

  it('a LID is translated to the phone so one contact is not split into two chats', async () => {
    expect(await resolveChatJid(LID, () => Promise.resolve('15550100001:2@s.whatsapp.net'))).toEqual({
      jid: '15550100001@s.whatsapp.net',
      lid: LID
    });
  });

  it('with no mapping yet, stores it keyed by the LID instead of losing the message', async () => {
    expect(await resolveChatJid(LID, () => Promise.resolve(null))).toEqual({ jid: LID, lid: LID });
  });

  it('a mapping error does not lose the message either', async () => {
    expect(await resolveChatJid(LID, fail)).toEqual({ jid: LID, lid: LID });
  });
});
