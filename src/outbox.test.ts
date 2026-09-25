import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import knex, { type Knex } from 'knex';
import type { WAMessage } from 'baileys';
import {
  dispatchNext,
  enqueueSend,
  enqueueText,
  markInterruptedSendsUncertain,
  outgoingContent,
  outgoingStatus,
  outboxLockKey,
  waitForOutcome,
  type OutboxDeps,
  type Outgoing,
  type SendRequest
} from './outbox.ts';
import { ingestMessage } from './ingest.ts';
import { CoreError } from './errors.ts';
import { testDbConnection } from './test-db.ts';

let db: Knex;
const ctx = () => ({ db, schema: 'public' });
const PHONE = '15550100009';
const CHAT = `${PHONE}@s.whatsapp.net`;
let NOW: Date;
const input = {
  slug: 'acc1',
  requestId: 'test-request-1',
  phone: PHONE,
  text: 'Hi!\ncould you send me the form? thanks!'
};

beforeAll(() => {
  db = knex({
    client: 'pg',
    connection: testDbConnection(),
    pool: { min: 1, max: 5 }
  });
});
afterAll(async () => {
  await db.destroy();
});
beforeEach(async () => {
  NOW = new Date();
  await db('wa_outbox').del();
  await db('wa_messages').del();
  await db('wa_chats').del();
  await db('wa_chats').insert(
    ['acc1', 'acc2'].map(slug => ({ slug, jid: CHAT, phone: PHONE, is_group: false }))
  );
});

function message(job: Outgoing): WAMessage {
  return {
    key: { remoteJid: job.chat_jid, id: job.message_id, fromMe: true },
    message: { conversation: job.body },
    messageTimestamp: Math.floor(NOW.getTime() / 1000)
  };
}

function worker(overrides: Partial<OutboxDeps> = {}): OutboxDeps {
  return {
    db,
    schema: 'public',
    slug: 'acc1',
    now: () => NOW,
    send: vi.fn(async job => message(job)),
    archive: async msg => {
      const result = await ingestMessage(
        {
          db,
          schema: 'public',
          slug: 'acc1',
          resolvePn: async () => null,
          chatName: () => null,
          now: () => NOW
        },
        msg
      );
      expect(['inserted', 'duplicate']).toContain(result.kind);
    },
    ...overrides
  };
}

describe('send queue', () => {
  it('does not send to a chat that only exists in the other account', async () => {
    await db('wa_chats').where({ slug: 'acc1' }).del();
    await expect(enqueueText(ctx(), input, NOW)).rejects.toThrow('no such chat');
    expect(await db('wa_outbox')).toHaveLength(0);
  });

  it('two simultaneous requests with the same id create a single send', async () => {
    const rows = await Promise.all([enqueueText(ctx(), input, NOW), enqueueText(ctx(), input, NOW)]);
    expect(rows[0]!.message_id).toBe(rows[1]!.message_id);
    await expect(enqueueText(ctx(), { ...input, text: 'other text' }, NOW)).rejects.toMatchObject({
      code: 'request_id_conflict'
    });
    expect(await db('wa_outbox')).toHaveLength(1);
  });

  it('two workers never take the same send, nor sends from another account', async () => {
    await enqueueText(ctx(), input, NOW);
    await enqueueText(ctx(), { ...input, slug: 'acc2' }, NOW);
    const deps = worker();
    await Promise.all([dispatchNext(deps), dispatchNext(deps)]);
    expect(deps.send).toHaveBeenCalledTimes(1);
    expect(await outgoingStatus(ctx(), 'acc2', input.requestId)).toMatchObject({ state: 'pending' });
  });

  it('never sends two messages of the account less than 20 s apart, whoever queued them', async () => {
    await enqueueText(ctx(), input, NOW);
    await enqueueText(ctx(), { ...input, requestId: 'test-request-2', text: 'another message' }, NOW);
    const deps = worker();
    await dispatchNext(deps);
    await dispatchNext(deps);
    expect(deps.send).toHaveBeenCalledTimes(1);
    NOW = new Date(NOW.getTime() + 20_000);
    await dispatchNext(deps);
    expect(deps.send).toHaveBeenCalledTimes(2);
  });

  it('a claim waits for its own account lock, not for another account', async () => {
    await enqueueText(ctx(), input, NOW);
    const deps = worker();
    const holder = await db.transaction();
    try {
      await holder.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [outboxLockKey('public', 'acc2')]);
      // With a deadline: if the lock were not per account, this would wait until acc2's is released.
      await Promise.race([
        dispatchNext(deps),
        new Promise((_, reject) => setTimeout(() => reject(new Error('the acc2 lock blocked acc1')), 2_000))
      ]);
      expect(deps.send).toHaveBeenCalledTimes(1);
      await enqueueText(ctx(), { ...input, requestId: 'test-request-2' }, NOW);
      NOW = new Date(NOW.getTime() + 20_000);
      await holder.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [outboxLockKey('public', 'acc1')]);
      const waiting = dispatchNext(deps);
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(deps.send).toHaveBeenCalledTimes(1);
      await holder.commit();
      await waiting;
      expect(deps.send).toHaveBeenCalledTimes(2);
    } finally {
      if (!holder.isCompleted()) {
        await holder.rollback();
      }
    }
  });

  it('a send in flight for 10 s holds back the next claim of the account; one from 36 s ago does not', async () => {
    await enqueueText(ctx(), input, NOW);
    await db('wa_outbox').insert({
      slug: 'acc1',
      request_id: 'stuck-request-1',
      chat_jid: CHAT,
      body: 'in flight',
      message_id: 'STUCK-1',
      state: 'sending',
      created_at: new Date(NOW.getTime() - 10_000),
      not_before: new Date(NOW.getTime() - 10_000),
      expires_at: new Date(NOW.getTime() + 50_000),
      started_at: new Date(NOW.getTime() - 10_000)
    });
    const deps = worker();
    await dispatchNext(deps);
    expect(deps.send).not.toHaveBeenCalled();
    await db('wa_outbox')
      .where({ request_id: 'stuck-request-1' })
      .update({ started_at: new Date(NOW.getTime() - 36_000) });
    await dispatchNext(deps);
    expect(deps.send).toHaveBeenCalledTimes(1);
  });

  it('after an interrupted send, what was queued 20 s earlier goes out when the hold ends, it does not expire', async () => {
    const started = new Date(NOW.getTime() - 30_000);
    await enqueueText(ctx(), input, new Date(started.getTime() - 20_000));
    await db('wa_outbox').insert({
      slug: 'acc1',
      request_id: 'stuck-request-1',
      chat_jid: CHAT,
      body: 'in flight',
      message_id: 'STUCK-1',
      state: 'sending',
      created_at: started,
      not_before: started,
      expires_at: new Date(started.getTime() + 60_000),
      started_at: started
    });
    const deps = worker();
    await dispatchNext(deps);
    expect(deps.send).not.toHaveBeenCalled();
    NOW = new Date(started.getTime() + 36_000);
    await dispatchNext(deps);
    expect(deps.send).toHaveBeenCalledTimes(1);
    expect(await outgoingStatus(ctx(), 'acc1', input.requestId)).toMatchObject({ state: 'sent' });
  });

  it('a send in flight in one account does not hold back the other', async () => {
    await enqueueText(ctx(), { ...input, slug: 'acc2' }, NOW);
    await db('wa_outbox').insert({
      slug: 'acc1',
      request_id: 'stuck-request-1',
      chat_jid: CHAT,
      body: 'in flight',
      message_id: 'STUCK-1',
      state: 'sending',
      created_at: NOW,
      not_before: NOW,
      expires_at: new Date(NOW.getTime() + 60_000),
      started_at: NOW
    });
    const deps = worker({ slug: 'acc2' });
    await dispatchNext(deps);
    expect(deps.send).toHaveBeenCalledTimes(1);
  });

  it('a send that ended uncertain holds back the next one until 35 s after it started', async () => {
    await enqueueText(ctx(), input, NOW);
    const started = NOW;
    await dispatchNext(worker({ send: vi.fn(() => Promise.reject(new Error('socket closed'))) }));
    expect(await outgoingStatus(ctx(), 'acc1', input.requestId)).toMatchObject({ state: 'uncertain' });
    await enqueueText(ctx(), { ...input, requestId: 'test-request-2' }, NOW);
    const deps = worker();

    NOW = new Date(started.getTime() + 34_999);
    await dispatchNext(deps);
    expect(deps.send).not.toHaveBeenCalled();
    NOW = new Date(started.getTime() + 35_000);
    await dispatchNext(deps);
    expect(deps.send).toHaveBeenCalledTimes(1);
  });

  it('a send cut short by a crash keeps holding the next one after startup marks it uncertain', async () => {
    const started = new Date(NOW.getTime() - 5_000);
    await enqueueText(ctx(), input, NOW);
    await db('wa_outbox').insert({
      slug: 'acc1',
      request_id: 'stuck-request-1',
      chat_jid: CHAT,
      body: 'in flight',
      message_id: 'STUCK-1',
      state: 'sending',
      created_at: started,
      not_before: started,
      expires_at: new Date(started.getTime() + 60_000),
      started_at: started
    });
    await markInterruptedSendsUncertain(ctx(), 'acc1');
    expect(await outgoingStatus(ctx(), 'acc1', 'stuck-request-1')).toMatchObject({
      state: 'uncertain',
      error: 'interrupted'
    });
    const deps = worker();

    await dispatchNext(deps);
    NOW = new Date(started.getTime() + 34_999);
    await dispatchNext(deps);
    expect(deps.send).not.toHaveBeenCalled();
    NOW = new Date(started.getTime() + 35_000);
    await dispatchNext(deps);
    expect(deps.send).toHaveBeenCalledTimes(1);
  });

  it('a recent failed send does not hold back the next one: it never went out', async () => {
    await enqueueText(ctx(), input, NOW);
    await dispatchNext(
      worker({ send: vi.fn(() => Promise.reject(new CoreError('attachment_missing', 'not found'))) })
    );
    expect(await outgoingStatus(ctx(), 'acc1', input.requestId)).toMatchObject({ state: 'failed' });
    await enqueueText(ctx(), { ...input, requestId: 'test-request-2' }, NOW);
    const deps = worker();
    NOW = new Date(NOW.getTime() + 1_000);
    await dispatchNext(deps);
    expect(deps.send).toHaveBeenCalledTimes(1);
  });

  it('an uncertain send started more than 35 s ago does not hold back the next one', async () => {
    const started = new Date(NOW.getTime() - 35_001);
    await enqueueText(ctx(), input, NOW);
    await db('wa_outbox').insert({
      slug: 'acc1',
      request_id: 'old-uncertain-1',
      chat_jid: CHAT,
      body: 'maybe sent',
      message_id: 'OLD-1',
      state: 'uncertain',
      error: 'socket closed',
      created_at: started,
      not_before: started,
      expires_at: new Date(started.getTime() + 60_000),
      started_at: started
    });
    const deps = worker();
    await dispatchNext(deps);
    expect(deps.send).toHaveBeenCalledTimes(1);
  });

  it('at startup every sending row of the account becomes uncertain/interrupted; nothing else changes', async () => {
    const row = (slug: string, requestId: string, state: Outgoing['state'], error: string | null = null) => ({
      slug,
      request_id: requestId,
      chat_jid: CHAT,
      body: requestId,
      message_id: `MSG-${requestId}`,
      state,
      error,
      created_at: NOW,
      not_before: NOW,
      expires_at: new Date(NOW.getTime() + 60_000),
      started_at: state === 'pending' ? null : NOW
    });
    const states: Outgoing['state'][] = ['pending', 'sent', 'uncertain', 'failed', 'expired', 'cancelled'];
    await db('wa_outbox').insert([
      row('acc1', 'just-started-1', 'sending'),
      { ...row('acc1', 'long-ago-1', 'sending'), started_at: new Date(NOW.getTime() - 3_600_000) },
      ...states.map(state =>
        row('acc1', `other-${state}`, state, state === 'uncertain' ? 'send_no_message' : null)
      ),
      row('acc2', 'other-account-1', 'sending')
    ]);
    const untouched = () =>
      db('wa_outbox').whereNotIn('request_id', ['just-started-1', 'long-ago-1']).orderBy('request_id');
    const before = await untouched();
    expect(before).toHaveLength(states.length + 1);

    await markInterruptedSendsUncertain(ctx(), 'acc1');

    expect(
      await db('wa_outbox')
        .where({ slug: 'acc1' })
        .whereIn('request_id', ['just-started-1', 'long-ago-1'])
        .select('state', 'error')
    ).toEqual([
      { state: 'uncertain', error: 'interrupted' },
      { state: 'uncertain', error: 'interrupted' }
    ]);
    expect(await untouched()).toEqual(before);
  });

  it('parallel dispatches of different accounts do not block each other', async () => {
    await enqueueText(ctx(), input, NOW);
    await enqueueText(ctx(), { ...input, slug: 'acc2' }, NOW);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const first = worker({
      send: vi.fn(async job => {
        await gate;
        return message(job);
      })
    });
    const second = worker({ slug: 'acc2', archive: async () => {} });
    const holding = dispatchNext(first);
    await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
    await dispatchNext(second);
    expect(second.send).toHaveBeenCalledTimes(1);
    release();
    await holding;
  });

  it('a bot that comes back late expires the send without sending it', async () => {
    await enqueueText(ctx(), input, new Date(NOW.getTime() - 61_000));
    const deps = worker();
    await dispatchNext(deps);
    expect(deps.send).not.toHaveBeenCalled();
    expect(await outgoingStatus(ctx(), 'acc1', input.requestId)).toMatchObject({ state: 'expired' });
    expect(await enqueueText(ctx(), input, NOW)).toMatchObject({ state: 'expired' });
  });

  it('repeating an id whose minute passed while pending returns it expired, and it stays expired', async () => {
    await enqueueText(ctx(), input, new Date(NOW.getTime() - 61_000));
    expect(await enqueueText(ctx(), input, NOW)).toMatchObject({ state: 'expired' });
    expect(await db('wa_outbox').where({ slug: 'acc1', request_id: input.requestId }).first()).toMatchObject({
      state: 'expired'
    });
  });

  it('repeating an id still within its minute returns it pending', async () => {
    await enqueueText(ctx(), input, new Date(NOW.getTime() - 30_000));
    expect(await enqueueText(ctx(), input, NOW)).toMatchObject({ state: 'pending' });
    expect(await db('wa_outbox').where({ slug: 'acc1', request_id: input.requestId }).first()).toMatchObject({
      state: 'pending'
    });
  });

  it('repeating an expired id with other text is still request_id_conflict', async () => {
    await enqueueText(ctx(), input, new Date(NOW.getTime() - 61_000));
    await expect(enqueueText(ctx(), { ...input, text: 'other text' }, NOW)).rejects.toMatchObject({
      code: 'request_id_conflict'
    });
  });

  it('a conflict on an id past its minute changes nothing: the row stays pending', async () => {
    await enqueueText(ctx(), input, new Date(NOW.getTime() - 61_000));
    await expect(enqueueText(ctx(), { ...input, text: 'other text' }, NOW)).rejects.toMatchObject({
      code: 'request_id_conflict'
    });
    expect(await db('wa_outbox').where({ slug: 'acc1', request_id: input.requestId }).first()).toMatchObject({
      state: 'pending',
      body: input.text
    });
  });

  it('enqueue expires by the now it receives, not by the system clock', async () => {
    const past = new Date('2001-01-01T00:00:00.000Z');
    await enqueueText(ctx(), input, past);
    expect(await enqueueText(ctx(), input, new Date(past.getTime() + 30_000))).toMatchObject({
      state: 'pending'
    });
    expect(await enqueueText(ctx(), input, new Date(past.getTime() + 61_000))).toMatchObject({
      state: 'expired'
    });
  });

  it('persists sending before the network, and a new worker does not automatically resume an interrupted attempt', async () => {
    await enqueueText(ctx(), input, NOW);
    let release!: (message: WAMessage) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => {
      entered = resolve;
    });
    const result = new Promise<WAMessage>(resolve => {
      release = resolve;
    });
    const dispatch = dispatchNext(
      worker({
        send: async () => {
          entered();
          return result;
        }
      })
    );
    await started;
    const row = await outgoingStatus(ctx(), 'acc1', input.requestId);
    expect(row).toMatchObject({ state: 'sending' });
    const restarted = worker();
    await dispatchNext(restarted);
    expect(restarted.send).not.toHaveBeenCalled();
    release(message(row!));
    await dispatch;
  });

  it('a transport failure stays uncertain and is never retried', async () => {
    await enqueueText(ctx(), input, NOW);
    const deps = worker({
      send: vi.fn(async () => {
        throw new Error('timeout after writing to the socket');
      })
    });
    await dispatchNext(deps);
    expect(await outgoingStatus(ctx(), 'acc1', input.requestId)).toMatchObject({ state: 'uncertain' });
    await enqueueText(ctx(), input, NOW);
    await dispatchNext(deps);
    expect(deps.send).toHaveBeenCalledTimes(1);
    expect(await db('wa_messages')).toHaveLength(0);
  });

  it('an error saying it was not sent (unusable attachment) stays failed and is never retried', async () => {
    await enqueueText(ctx(), input, NOW);
    const deps = worker({
      send: vi.fn(async () => {
        throw new CoreError('attachment_missing', 'attachment not found in the media folder');
      })
    });
    await dispatchNext(deps);
    expect(await outgoingStatus(ctx(), 'acc1', input.requestId)).toMatchObject({
      state: 'failed',
      error: 'attachment_missing',
      sent_at: null
    });
    await dispatchNext(deps);
    expect(deps.send).toHaveBeenCalledTimes(1);
  });

  it('an archiving failure after the send keeps sent and does not repeat the message', async () => {
    await enqueueText(ctx(), input, NOW);
    const deps = worker({
      archive: async () => {
        throw new Error('database unavailable');
      }
    });
    await dispatchNext(deps);
    expect(await outgoingStatus(ctx(), 'acc1', input.requestId)).toMatchObject({
      state: 'sent',
      error: 'archive_failed: database unavailable'
    });
    await dispatchNext(deps);
    expect(deps.send).toHaveBeenCalledTimes(1);
  });
});

describe('beforeDispatch hook', () => {
  it('if it throws, nothing is sent and the row stays pending', async () => {
    await enqueueText(ctx(), input, NOW);
    const deps = worker({
      beforeDispatch: async () => {
        throw new Error('hook down');
      }
    });
    await expect(dispatchNext(deps)).rejects.toThrow('hook down');
    expect(deps.send).not.toHaveBeenCalled();
    expect(await outgoingStatus(ctx(), 'acc1', input.requestId)).toMatchObject({ state: 'pending' });
  });

  it('runs inside the claim transaction and before expiring pending sends', async () => {
    await enqueueText(ctx(), input, new Date(NOW.getTime() - 61_000));
    const seen: { isTransaction: boolean | undefined; state: string }[] = [];
    const deps = worker({
      beforeDispatch: async trx => {
        const row = await trx<Outgoing>('wa_outbox')
          .where({ slug: 'acc1', request_id: input.requestId })
          .first();
        seen.push({ isTransaction: trx.isTransaction, state: row!.state });
      }
    });
    await dispatchNext(deps);
    expect(seen).toEqual([{ isTransaction: true, state: 'pending' }]);
    // Read directly: `outgoingStatus` expires on its own and would hide it if the dispatcher did not.
    expect(await db('wa_outbox').where({ slug: 'acc1', request_id: input.requestId }).first()).toMatchObject({
      state: 'expired'
    });
  });

  it('runs with the account lock already taken', async () => {
    const held: boolean[] = [];
    const deps = worker({
      slug: 'acc1',
      beforeDispatch: async trx => {
        // From another session: if the lock were taken after the hook, it would be free.
        const probe = await db.transaction();
        try {
          const result = (await probe.raw('select pg_try_advisory_xact_lock(hashtext(?)) as free', [
            outboxLockKey('public', 'acc1')
          ])) as { rows: { free: boolean }[] };
          held.push(!result.rows[0]!.free);
        } finally {
          await probe.rollback();
        }
        await trx.raw('select 1');
      }
    });
    await dispatchNext(deps);
    expect(held).toEqual([true]);
  });

  it('the lock of an account in one schema does not block the same account in another schema', async () => {
    const free: Record<string, boolean> = {};
    const deps = worker({
      slug: 'acc1',
      beforeDispatch: async () => {
        for (const schema of ['public', 'other_install']) {
          const probe = await db.transaction();
          try {
            const result = (await probe.raw('select pg_try_advisory_xact_lock(hashtext(?)) as free', [
              outboxLockKey(schema, 'acc1')
            ])) as { rows: { free: boolean }[] };
            free[schema] = result.rows[0]!.free;
          } finally {
            await probe.rollback();
          }
        }
      }
    });
    await dispatchNext(deps);
    expect(free).toEqual({ public: false, other_install: true });
  });

  it('what it wrote before throwing is rolled back with the round', async () => {
    await enqueueText(ctx(), input, NOW);
    const deps = worker({
      beforeDispatch: async trx => {
        await trx('wa_outbox').where({ slug: 'acc1' }).update({ state: 'cancelled' });
        throw new Error('hook down after writing');
      }
    });
    await expect(dispatchNext(deps)).rejects.toThrow('hook down');
    expect(await outgoingStatus(ctx(), 'acc1', input.requestId)).toMatchObject({ state: 'pending' });
  });
});

describe('content of a send with a file', () => {
  let media: string;
  beforeEach(async () => {
    media = await mkdtemp(join(tmpdir(), 'wa-outgoing-content-'));
    await mkdir(join(media, 'acc1/1'), { recursive: true });
    await writeFile(join(media, 'acc1/1/photo.jpg'), 'jpg');
    await writeFile(join(media, 'acc1/1/sheet.pdf'), 'pdf');
  });
  afterEach(async () => {
    await rm(media, { recursive: true, force: true });
  });
  const job = (media_path: string | null, mime: string | null) =>
    ({ body: 'Here you go', media_path, mime, filename: media_path && 'sheet.pdf' }) as Outgoing;

  it('sends text, an image or a document with a caption', () => {
    expect(outgoingContent(job(null, null), media)).toEqual({ text: 'Here you go' });
    expect(outgoingContent(job('acc1/1/photo.jpg', 'image/jpeg'), media)).toEqual({
      image: { url: join(media, 'acc1/1/photo.jpg') },
      caption: 'Here you go'
    });
    expect(outgoingContent(job('acc1/1/sheet.pdf', 'application/pdf'), media)).toEqual({
      document: { url: join(media, 'acc1/1/sheet.pdf') },
      mimetype: 'application/pdf',
      fileName: 'sheet.pdf',
      caption: 'Here you go'
    });
    expect(outgoingContent({ ...job('acc1/1/photo.jpg', 'image/jpeg'), body: '' }, media)).toEqual({
      image: { url: join(media, 'acc1/1/photo.jpg') }
    });
  });

  it('a symlink pointing outside is not sent; one pointing inside is', async () => {
    await writeFile(join(media, '..', `${basename(media)}-secret.pdf`), 'private');
    await symlink(join(media, '..', `${basename(media)}-secret.pdf`), join(media, 'acc1/1/outside.pdf'));
    await symlink(join(media, 'acc1/1/sheet.pdf'), join(media, 'acc1/1/inside.pdf'));
    try {
      expect(() => outgoingContent(job('acc1/1/outside.pdf', 'application/pdf'), media)).toThrow(CoreError);
      expect(() => outgoingContent(job('acc1/1/outside.pdf', 'application/pdf'), media)).toThrow(
        'outside the media folder'
      );
      expect(outgoingContent(job('acc1/1/inside.pdf', 'application/pdf'), media)).toMatchObject({
        document: { url: join(media, 'acc1/1/sheet.pdf') }
      });
    } finally {
      await rm(join(media, '..', `${basename(media)}-secret.pdf`));
    }
  });

  it('without a filename, an inside symlink is sent with the requested name, not the target name', async () => {
    await symlink(join(media, 'acc1/1/sheet.pdf'), join(media, 'acc1/1/inside.pdf'));
    expect(
      outgoingContent({ ...job('acc1/1/inside.pdf', 'application/pdf'), filename: null }, media)
    ).toMatchObject({ document: { url: join(media, 'acc1/1/sheet.pdf') }, fileName: 'inside.pdf' });
  });

  it('a directory as attachment is not sent', () => {
    expect(() => outgoingContent(job('acc1/1', 'application/pdf'), media)).toThrow(CoreError);
    expect(() => outgoingContent(job('acc1/1', 'application/pdf'), media)).toThrow('not a regular file');
  });

  it('the root may be a symlink', async () => {
    const link = `${media}-link`;
    await symlink(media, link);
    try {
      expect(outgoingContent(job('acc1/1/sheet.pdf', 'application/pdf'), link)).toMatchObject({
        document: { url: join(media, 'acc1/1/sheet.pdf') }
      });
    } finally {
      await rm(link);
    }
  });

  it('a sibling directory with the same prefix does not count as inside', async () => {
    const sibling = `${media}-other`;
    await mkdir(sibling);
    await writeFile(join(sibling, 'x.pdf'), 'private');
    await symlink(join(sibling, 'x.pdf'), join(media, 'acc1/1/sibling.pdf'));
    try {
      expect(() => outgoingContent(job(`../${basename(sibling)}/x.pdf`, 'application/pdf'), media)).toThrow(
        'outside the media folder'
      );
      expect(() => outgoingContent(job('acc1/1/sibling.pdf', 'application/pdf'), media)).toThrow(
        'outside the media folder'
      );
    } finally {
      await rm(sibling, { recursive: true, force: true });
    }
  });

  it('an attachment outside the media folder or missing is not sent', () => {
    expect(() => outgoingContent(job('../keys.txt', 'text/plain'), media)).toThrow(CoreError);
    expect(() => outgoingContent(job('../keys.txt', 'text/plain'), media)).toThrow(
      'outside the media folder'
    );
    expect(() => outgoingContent(job('acc1/1/missing.pdf', 'application/pdf'), media)).toThrow(CoreError);
  });
});

describe('waitForOutcome', () => {
  const request = {
    slug: 'acc1',
    requestId: 'wait-request-1',
    phone: '15550100001',
    text: 'Hi Alice, the keys are in the box.'
  };

  beforeEach(async () => {
    await db('wa_chats').insert({
      slug: 'acc1',
      jid: '15550100001@s.whatsapp.net',
      phone: '15550100001',
      is_group: false
    });
  });

  it('returns the send as soon as the bot settles it', async () => {
    const row = await enqueueText(ctx(), request, new Date());
    const sleep = vi.fn(async () => {
      await db('wa_outbox').where({ slug: 'acc1', request_id: row.request_id }).update({ state: 'sent' });
    });
    const outcome = await waitForOutcome(ctx(), row, { sleep, intervalMs: 7 });
    expect(outcome).toMatchObject({ request_id: 'wait-request-1', state: 'sent' });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(7);
  });

  it('when the wait runs out it returns the send as it is, without throwing', async () => {
    const row = await enqueueText(ctx(), request, new Date());
    const sleep = vi.fn(async () => {});
    const outcome = await waitForOutcome(ctx(), row, { sleep, attempts: 2 });
    expect(outcome.state).toBe('pending');
    expect(sleep).toHaveBeenCalledTimes(2);
  });
});

describe('enqueueSend', () => {
  let mediaDir: string;
  let source: string;
  const base = { slug: 'acc1', text: 'Hi Alice' };

  beforeEach(async () => {
    mediaDir = await mkdtemp(join(tmpdir(), 'enqueue-send-media-'));
    source = await mkdtemp(join(tmpdir(), 'enqueue-send-src-'));
    await db('wa_chats').insert([
      { slug: 'acc1', jid: '15550100001@s.whatsapp.net', phone: '15550100001', is_group: false },
      { slug: 'acc1', jid: '15550100002-1@g.us', phone: null, is_group: true }
    ]);
  });
  afterEach(async () => {
    await rm(mediaDir, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  });

  it('a caller alias goes to its phone; a ...@g.us, to the group', async () => {
    const context = { mediaDir, now: new Date(), aliases: { alice: '15550100001' } };
    const toAlias = await enqueueSend(ctx(), { ...base, requestId: 'send-alias-1', to: 'Alice' }, context);
    const toGroup = await enqueueSend(
      ctx(),
      { ...base, requestId: 'send-group-1', to: '15550100002-1@g.us' },
      context
    );
    expect(toAlias.chat_jid).toBe('15550100001@s.whatsapp.net');
    expect(toGroup.chat_jid).toBe('15550100002-1@g.us');
  });

  it('copies the attachment to outgoing/<sha256> and the send does not depend on the original', async () => {
    const path = join(source, 'invoice.pdf');
    await writeFile(path, 'pdf-bytes');
    const row = await enqueueSend(
      ctx(),
      { ...base, text: '', requestId: 'send-file-1', to: '15550100001', file: { path } },
      { mediaDir, now: new Date() }
    );
    await rm(path);
    const hash = createHash('sha256').update('pdf-bytes').digest('hex');
    expect(row).toMatchObject({
      media_path: `outgoing/${hash}`,
      mime: 'application/octet-stream',
      filename: 'invoice.pdf'
    });
    expect(await readFile(join(mediaDir, 'outgoing', hash), 'utf8')).toBe('pdf-bytes');
    expect((await stat(join(mediaDir, 'outgoing', hash))).mode & 0o777).toBe(0o600);
  });

  it('if the attachment does not exist nothing is queued', async () => {
    const send = enqueueSend(
      ctx(),
      { ...base, requestId: 'send-file-2', to: '15550100001', file: { path: join(source, 'nope.pdf') } },
      { mediaDir, now: new Date() }
    );
    await expect(send).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await db('wa_outbox').where({ slug: 'acc1' })).toEqual([]);
  });

  it('an invalid send with an attachment leaves no file in outgoing/', async () => {
    const path = join(source, 'invoice.pdf');
    await writeFile(path, 'pdf-bytes');
    const context = { mediaDir, now: new Date() };
    const file = { path };
    const cases: [Partial<SendRequest>, string][] = [
      [{ to: '123' }, 'invalid_phone'],
      [{ to: '15550109999' }, 'chat_not_found'],
      [{ requestId: 'short' }, 'invalid_request_id'],
      [{ slug: 'BAD SLUG' }, 'invalid_account']
    ];
    for (const [change, code] of cases) {
      await expect(
        enqueueSend(ctx(), { ...base, requestId: 'send-file-3', to: '15550100001', file, ...change }, context)
      ).rejects.toMatchObject({ code });
    }
    await expect(readdir(mediaDir)).resolves.toEqual([]);
  });

  it('the same id with the same file and another mime is request_id_conflict', async () => {
    const path = join(source, 'invoice.pdf');
    await writeFile(path, 'pdf-bytes');
    const context = { mediaDir, now: new Date() };
    const request = { ...base, requestId: 'send-file-5', to: '15550100001' };
    await enqueueSend(ctx(), { ...request, file: { path, mime: 'application/pdf' } }, context);
    await expect(
      enqueueSend(ctx(), { ...request, file: { path, mime: 'image/png' } }, context)
    ).rejects.toMatchObject({ code: 'request_id_conflict' });
    expect(await db('wa_outbox').where({ slug: 'acc1' })).toHaveLength(1);
  });

  it('the same id with the same bytes and mime under another file name is request_id_conflict', async () => {
    const first = join(source, 'invoice.pdf');
    const renamed = join(source, 'receipt.pdf');
    await writeFile(first, 'pdf-bytes');
    await writeFile(renamed, 'pdf-bytes');
    const context = { mediaDir, now: new Date() };
    const request = { ...base, requestId: 'send-file-7', to: '15550100001' };
    await enqueueSend(ctx(), { ...request, file: { path: first, mime: 'application/pdf' } }, context);
    await expect(
      enqueueSend(ctx(), { ...request, file: { path: renamed, mime: 'application/pdf' } }, context)
    ).rejects.toMatchObject({ code: 'request_id_conflict' });
    expect(await db('wa_outbox').where({ slug: 'acc1' })).toHaveLength(1);
  });

  it('a repeated id with another file copies no file: only the first one is in outgoing/', async () => {
    const first = join(source, 'first.pdf');
    const second = join(source, 'second.pdf');
    await writeFile(first, 'first-bytes');
    await writeFile(second, 'second-bytes');
    const context = { mediaDir, now: new Date() };
    const request = { ...base, requestId: 'send-file-6', to: '15550100001' };
    await enqueueSend(ctx(), { ...request, file: { path: first } }, context);
    await expect(enqueueSend(ctx(), { ...request, file: { path: second } }, context)).rejects.toMatchObject({
      code: 'request_id_conflict'
    });
    const hash = createHash('sha256').update('first-bytes').digest('hex');
    expect(await readdir(join(mediaDir, 'outgoing'))).toEqual([hash]);
  });

  it('an unreadable attachment still fails before the destination is checked', async () => {
    const send = enqueueSend(
      ctx(),
      { ...base, requestId: 'send-file-4', to: '123', file: { path: join(source, 'nope.pdf') } },
      { mediaDir, now: new Date() }
    );
    await expect(send).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
