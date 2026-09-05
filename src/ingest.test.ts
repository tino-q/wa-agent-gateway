import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import knex, { type Knex } from 'knex';
import type { proto } from 'baileys';
import { ingestBatch, ingestChats, ingestMessage, type IngestDeps, type IncomingMessage } from './ingest.ts';
import { testDbConnection } from './test-db.ts';

let db: Knex;

const NOW = new Date('2026-09-05T10:00:00.000Z');
const CHAT = '15550100001@s.whatsapp.net';
const LID = '4321@lid';
/** 2025-09-05T10:00:00Z in epoch seconds. */
const EPOCH = Date.UTC(2025, 8, 5, 10) / 1000;
/** A timestamp past the largest Date: the insert fails. */
const BROKEN_TS = 10 ** 15;

beforeAll(() => {
  db = knex({
    client: 'pg',
    connection: testDbConnection(),
    pool: { min: 1, max: 3 }
  });
});

afterAll(async () => {
  await db.destroy();
});

beforeEach(async () => {
  await db('wa_messages').del();
  await db('wa_chats').del();
  await db('wa_events').del();
});

function deps(overrides: Partial<IngestDeps> = {}): IngestDeps {
  return {
    db,
    schema: 'public',
    slug: 'acc1',
    resolvePn: () => Promise.resolve(null),
    chatName: () => null,
    now: () => NOW,
    ...overrides
  };
}

function msg(overrides: Record<string, unknown> = {}): IncomingMessage {
  return {
    key: { id: 'MSG1', remoteJid: CHAT, fromMe: false },
    messageTimestamp: EPOCH,
    pushName: 'Alice Example',
    message: { conversation: 'hello' },
    ...overrides
  } as IncomingMessage;
}

describe('ingestMessage', () => {
  it('inserts the message and upserts the chat', async () => {
    expect(await ingestMessage(deps(), msg())).toEqual({ kind: 'inserted' });

    const rows = await db('wa_messages').select('*');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      slug: 'acc1',
      chat_jid: CHAT,
      id: 'MSG1',
      from_me: false,
      type: 'text',
      body: 'hello',
      sender_name: 'Alice Example'
    });

    const chats = await db('wa_chats').select('*');
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({
      jid: CHAT,
      phone: '15550100001',
      is_group: false,
      name: 'Alice Example'
    });
  });

  it('an identical second one does not duplicate: dedupe is ON CONFLICT DO NOTHING', async () => {
    await ingestMessage(deps(), msg());
    expect(await ingestMessage(deps(), msg())).toEqual({ kind: 'duplicate' });
    expect(await db('wa_messages').count({ n: '*' })).toEqual([{ n: '1' }]);
  });

  it('the same id in both directions is two messages, not one', async () => {
    await ingestMessage(deps(), msg());
    await ingestMessage(deps(), msg({ key: { id: 'MSG1', remoteJid: CHAT, fromMe: true } }));
    expect(await db('wa_messages').count({ n: '*' })).toEqual([{ n: '2' }]);
  });

  it('the known chat name wins over the pushName, and is not overwritten with null', async () => {
    await ingestMessage(deps({ chatName: () => 'Alice — Catering' }), msg());
    await ingestMessage(deps(), msg({ key: { id: 'MSG2', remoteJid: CHAT, fromMe: true }, pushName: null }));
    const chat = await db('wa_chats').where({ jid: CHAT }).first();
    expect(chat.name).toBe('Alice — Catering');
  });

  it('in a group the pushName does not rename the group', async () => {
    const group = '15550100009-1@g.us';
    await ingestMessage(
      deps(),
      msg({ key: { id: 'G1', remoteJid: group, fromMe: false, participant: '15550100002@s.whatsapp.net' } })
    );
    const chat = await db('wa_chats').where({ jid: group }).first();
    expect(chat).toMatchObject({ name: null, is_group: true, phone: null });
    const row = await db('wa_messages').where({ id: 'G1' }).first();
    expect(row.sender_jid).toBe('15550100002@s.whatsapp.net');
  });

  it('a LID and its phone end up in the same chat', async () => {
    await ingestMessage(deps(), msg());
    await ingestMessage(
      deps({ resolvePn: () => Promise.resolve(CHAT) }),
      msg({ key: { id: 'MSG2', remoteJid: LID, fromMe: false } })
    );

    const chats = await db('wa_chats').select('*');
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ jid: CHAT, lid: LID });
    expect(await db('wa_messages').where({ chat_jid: CHAT }).count({ n: '*' })).toEqual([{ n: '2' }]);
  });

  it('without a LID mapping it stores the message anyway, with the LID as the chat', async () => {
    await ingestMessage(deps(), msg({ key: { id: 'L1', remoteJid: LID, fromMe: false } }));
    const row = await db('wa_messages').where({ id: 'L1' }).first();
    expect(row.chat_jid).toBe(LID);
  });

  it('a PDF goes in pending download', async () => {
    await ingestMessage(
      deps(),
      msg({
        key: { id: 'DOC1', remoteJid: CHAT, fromMe: false },
        message: {
          documentWithCaptionMessage: {
            message: {
              documentMessage: {
                mimetype: 'application/pdf',
                fileName: 'party.pdf',
                fileLength: 2048,
                caption: 'quote'
              }
            }
          }
        }
      })
    );
    const row = await db('wa_messages').where({ id: 'DOC1' }).first();
    expect(row).toMatchObject({
      type: 'document',
      filename: 'party.pdf',
      mime: 'application/pdf',
      media_status: 'pending',
      media_attempts: 0,
      body: 'quote'
    });
    expect(row.size).toBe('2048');
  });

  it('an edit stores the new text and marks the old one as edited', async () => {
    await ingestMessage(
      deps(),
      msg({ key: { id: 'ORIG', remoteJid: CHAT, fromMe: false }, message: { conversation: 'it is 1000' } })
    );
    const outcome = await ingestMessage(
      deps(),
      msg({
        key: { id: 'EDIT', remoteJid: CHAT, fromMe: false },
        message: {
          protocolMessage: { type: 14, key: { id: 'ORIG' }, editedMessage: { conversation: 'it is 1200' } }
        }
      })
    );
    expect(outcome).toEqual({ kind: 'edit' });

    const original = await db('wa_messages').where({ id: 'ORIG' }).first();
    const edit = await db('wa_messages').where({ id: 'EDIT' }).first();
    expect(original.edited_at).not.toBeNull();
    expect(original.body).toBe('it is 1000');
    expect(edit).toMatchObject({ body: 'it is 1200', edits: 'ORIG' });
  });

  it('a revoke marks the original and inserts nothing new', async () => {
    await ingestMessage(deps(), msg({ key: { id: 'ORIG', remoteJid: CHAT, fromMe: false } }));
    expect(
      await ingestMessage(
        deps(),
        msg({
          key: { id: 'REV', remoteJid: CHAT, fromMe: false },
          message: { protocolMessage: { type: 0, key: { id: 'ORIG' } } }
        })
      )
    ).toEqual({ kind: 'revoke' });

    const original = await db('wa_messages').where({ id: 'ORIG' }).first();
    expect(original.revoked_at).not.toBeNull();
    expect(await db('wa_messages').count({ n: '*' })).toEqual([{ n: '1' }]);
  });

  it('an unknown type is stored anyway and the gap is logged', async () => {
    expect(await ingestMessage(deps(), msg({ message: { interactiveResponseMessage: {} } }))).toEqual({
      kind: 'unknown'
    });
    const row = await db('wa_messages').where({ id: 'MSG1' }).first();
    expect(row.type).toBe('unknown');
    const event = await db('wa_events').where({ type: 'unknown_type' }).first();
    expect(event.metadata).toMatchObject({ typeKey: 'interactiveResponseMessage', id: 'MSG1' });
  });

  it.each([
    [
      'status@broadcast',
      msg({ key: { id: 'S', remoteJid: 'status@broadcast', fromMe: false } }),
      'status_broadcast'
    ],
    ['no key', { key: { fromMe: false } } as IncomingMessage, 'no_key'],
    ['a reaction', msg({ message: { reactionMessage: { text: '👍' } } }), 'reaction']
  ])('skips %s without writing anything', async (_label, input, reason) => {
    expect(await ingestMessage(deps(), input)).toEqual({ kind: 'skipped', reason });
    expect(await db('wa_messages').count({ n: '*' })).toEqual([{ n: '0' }]);
    expect(await db('wa_chats').count({ n: '*' })).toEqual([{ n: '0' }]);
  });

  it('a message that blows up does not break the ingest: it is logged and it moves on', async () => {
    const outcome = await ingestMessage(deps(), msg({ messageTimestamp: BROKEN_TS }));
    expect(outcome.kind).toBe('error');
    const event = await db('wa_events').where({ type: 'ingest_error' }).first();
    expect(event.metadata).toMatchObject({ id: 'MSG1' });
  });
});

describe('ingestBatch', () => {
  it('counts by outcome and does not stop at the first problem', async () => {
    const counters = await ingestBatch(deps(), [
      msg(),
      msg(),
      msg({ key: { id: 'MSG2', remoteJid: CHAT, fromMe: false } }),
      msg({ key: { id: 'S', remoteJid: 'status@broadcast', fromMe: false } }),
      msg({ key: { id: 'BOOM', remoteJid: CHAT, fromMe: false }, messageTimestamp: BROKEN_TS })
    ]);
    expect(counters).toEqual({
      inserted: 2,
      duplicate: 1,
      edit: 0,
      revoke: 0,
      unknown: 0,
      skipped: 1,
      error: 1
    });
  });
});

describe('ingestChats', () => {
  it('upserts history sync chats even before any message arrives', async () => {
    const count = await ingestChats(deps(), [
      { id: CHAT, name: 'Alice Example' },
      { id: '15550100009-1@g.us', name: 'Book Club' },
      { id: 'status@broadcast', name: 'statuses' },
      { id: null, name: 'no id' }
    ]);
    expect(count).toBe(2);
    const rows = await db('wa_chats').orderBy('jid');
    expect(
      rows.map((r: { jid: string; name: string; is_group: boolean }) => [r.jid, r.name, r.is_group])
    ).toEqual([
      [CHAT, 'Alice Example', false],
      ['15550100009-1@g.us', 'Book Club', true]
    ]);
  });

  it('does not overwrite the name with null on a second pass', async () => {
    await ingestChats(deps(), [{ id: CHAT, name: 'Alice Example' }]);
    await ingestChats(deps(), [{ id: CHAT, name: null }]);
    const chat = await db('wa_chats').where({ jid: CHAT }).first();
    expect(chat.name).toBe('Alice Example');
  });
});

/** The Baileys type asks for more fields than a fixture needs. */
export type _ProtoCheck = proto.IMessageKey;
