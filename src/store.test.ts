import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import {
  downloadNow,
  heartbeat,
  logEvent,
  markEdited,
  markRevoked,
  phoneJidForLid,
  upsertChat
} from './store.ts';
import { testDbConnection } from './test-db.ts';

let db: Knex;
const ctx = () => ({ db, schema: 'public' });

const NOW = new Date('2026-09-05T10:00:00.000Z');
const CHAT = '15550100001@s.whatsapp.net';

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

describe('heartbeat', () => {
  it('writes the heartbeat with the connection state, which is what the watchdog reads', async () => {
    await heartbeat(ctx(), 'acc1', 'connected');
    const row = await db('wa_events').where({ slug: 'acc1', type: 'heartbeat' }).first();
    expect(row.metadata).toEqual({ state: 'connected' });
  });

  it('prunes old heartbeats: they are liveness telemetry, not history', async () => {
    await db('wa_events').insert([
      { slug: 'acc1', type: 'heartbeat', created_at: new Date('2026-08-01T00:00:00Z') },
      { slug: 'acc1', type: 'connected', created_at: new Date('2026-08-01T00:00:00Z') }
    ]);
    await heartbeat(ctx(), 'acc1', 'connected');

    const heartbeats = await db('wa_events').where({ slug: 'acc1', type: 'heartbeat' });
    expect(heartbeats).toHaveLength(1);
    // Events that are NOT heartbeats are left alone: those are history.
    expect(await db('wa_events').where({ type: 'connected' }).count({ n: '*' })).toEqual([{ n: '1' }]);
  });

  it('does not prune the heartbeats of another account', async () => {
    await db('wa_events').insert({
      slug: 'acc2',
      type: 'heartbeat',
      created_at: new Date('2026-08-01T00:00:00Z')
    });
    await heartbeat(ctx(), 'acc1', 'connected');
    expect(await db('wa_events').where({ slug: 'acc2' }).count({ n: '*' })).toEqual([{ n: '1' }]);
  });
});

describe('upsertChat', () => {
  it('the second upsert fills in, never overwrites', async () => {
    await upsertChat(ctx(), {
      slug: 'acc1',
      jid: CHAT,
      lid: null,
      name: 'Alice Example',
      phone: '15550100001',
      is_group: false,
      last_message_at: NOW
    });
    await upsertChat(ctx(), {
      slug: 'acc1',
      jid: CHAT,
      lid: '15550100077@lid',
      name: null,
      phone: null,
      is_group: false,
      last_message_at: null
    });

    const chat = await db('wa_chats').where({ jid: CHAT }).first();
    expect(chat).toMatchObject({ name: 'Alice Example', phone: '15550100001', lid: '15550100077@lid' });
    expect(chat.last_message_at).toEqual(NOW);
  });

  it('last_message_at keeps the newest, whatever order they arrive in', async () => {
    const older = new Date('2025-01-01T00:00:00Z');
    const base = {
      slug: 'acc1',
      jid: CHAT,
      lid: null,
      name: null,
      phone: null,
      is_group: false
    };
    await upsertChat(ctx(), { ...base, last_message_at: NOW });
    await upsertChat(ctx(), { ...base, last_message_at: older });
    expect((await db('wa_chats').where({ jid: CHAT }).first()).last_message_at).toEqual(NOW);
  });
});

describe('phoneJidForLid', () => {
  const chat = { name: null, phone: null, is_group: false, last_message_at: null };

  it('returns the phone JID of the chat with that LID, not the row keyed by the LID', async () => {
    await upsertChat(ctx(), { ...chat, slug: 'acc1', jid: '15550100077@lid', lid: '15550100077@lid' });
    await upsertChat(ctx(), { ...chat, slug: 'acc1', jid: CHAT, lid: '15550100077@lid' });
    expect(await phoneJidForLid(ctx(), 'acc1', '15550100077@lid')).toBe(CHAT);
  });

  it('if two phones share the LID, null: nobody guesses whose history it is', async () => {
    await upsertChat(ctx(), { ...chat, slug: 'acc1', jid: CHAT, lid: '15550100077@lid' });
    await upsertChat(ctx(), {
      ...chat,
      slug: 'acc1',
      jid: '15550100002@s.whatsapp.net',
      lid: '15550100077@lid'
    });
    expect(await phoneJidForLid(ctx(), 'acc1', '15550100077@lid')).toBeNull();
  });

  it('without a known pair in that account, null', async () => {
    await upsertChat(ctx(), { ...chat, slug: 'acc2', jid: CHAT, lid: '15550100077@lid' });
    expect(await phoneJidForLid(ctx(), 'acc1', '15550100077@lid')).toBeNull();
  });
});

describe('markEdited / markRevoked', () => {
  it('on a message we do not have, they affect no rows', async () => {
    const key = { slug: 'acc1', chat_jid: CHAT, id: 'GHOST', from_me: false };
    expect(await markEdited(ctx(), key, NOW)).toBe(0);
    expect(await markRevoked(ctx(), key, NOW)).toBe(0);
  });
});

describe('logEvent', () => {
  it('without metadata it stores null, not an empty object', async () => {
    await logEvent(ctx(), { slug: 'acc1', type: 'connected' });
    const row = await db('wa_events').first();
    expect(row.metadata).toBeNull();
    expect(row.chat_jid).toBeNull();
  });
});

describe('downloadNow', () => {
  const KEY = { slug: 'acc1', chat_jid: '15550100001@s.whatsapp.net', id: 'AUDIO-1', from_me: false };
  const media = () => db('wa_messages').where({ slug: KEY.slug, id: KEY.id });

  function errorOf(promise: Promise<unknown>): Promise<unknown> {
    return promise.then(
      () => undefined,
      (err: unknown) => err
    );
  }

  beforeEach(async () => {
    await db('wa_chats').insert({ slug: 'acc1', jid: KEY.chat_jid, phone: '15550100001', is_group: false });
    await db('wa_messages').insert({
      ...KEY,
      ts: NOW,
      type: 'audio',
      mime: 'audio/ogg',
      media_status: 'failed_retryable',
      media_attempts: 4,
      media_error: 'socket hang up',
      raw: JSON.stringify({})
    });
  });

  it('a failed download is requeued and waited for until the bot downloads it', async () => {
    const seen: unknown[] = [];
    const sleep = async (ms: number) => {
      seen.push(await media().first('media_status', 'media_attempts', 'media_error'));
      expect(ms).toBe(5);
      await media().update({ media_status: 'downloaded', media_path: 'acc1/audio-1.ogg' });
    };
    const msg = await downloadNow(ctx(), KEY, { sleep, intervalMs: 5 });
    expect(seen).toEqual([{ media_status: 'pending', media_attempts: 0, media_error: null }]);
    expect(msg).toMatchObject({ id: 'AUDIO-1', media_status: 'downloaded', media_path: 'acc1/audio-1.ogg' });
  });

  it('if the bot marks it permanent while waiting, throws media_gone', async () => {
    const sleep = async () => {
      await media().update({ media_status: 'failed_permanent' });
    };
    expect(await errorOf(downloadNow(ctx(), KEY, { sleep }))).toMatchObject({
      code: 'media_gone',
      details: { id: 'AUDIO-1' }
    });
  });

  it('if it does not arrive in time, throws media_wait_timeout with how long it waited', async () => {
    const sleep = vi.fn(async () => {});
    const err = await errorOf(downloadNow(ctx(), KEY, { sleep, intervalMs: 10, attempts: 3 }));
    expect(err).toMatchObject({ code: 'media_wait_timeout', details: { id: 'AUDIO-1', waitedMs: 30 } });
    expect(sleep).toHaveBeenCalledTimes(3);
  });
});
