import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { Notice } from './config.ts';
import knex, { type Knex } from 'knex';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { failing, fakeTranscribers, type FakeBehavior } from './fake-transcribers.ts';
import { PermanentTranscriptionError, TranscriberPausedError } from './transcriber.ts';
import {
  claimNextTranscription,
  claimTranscriptionByKey,
  ensureAudioInDb,
  exhaustedNotice,
  transcribeJob,
  transcribeNext,
  type Exhausted,
  type TranscriptionDeps
} from './transcription.ts';
import { testDbConnection } from './test-db.ts';

let db: Knex;
const ctx = () => ({ db, schema: 'public' });

const NOW = new Date('2026-11-14T10:00:00.000Z');
const CHAT = '15550100001@s.whatsapp.net';
const MIN = 60_000;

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
  await db('wa_messages').del();
  await db('wa_chats').del();
});

async function seedAudio(overrides: Record<string, unknown> = {}): Promise<void> {
  await db('wa_messages').insert({
    slug: 'acc1',
    chat_jid: CHAT,
    id: 'A1',
    from_me: false,
    ts: NOW,
    type: 'audio',
    mime: 'audio/ogg',
    media_status: 'downloaded',
    audio: Buffer.from('ogg'),
    raw: JSON.stringify({}),
    ...overrides
  });
}

function deps(
  behavior: { a?: FakeBehavior; b?: FakeBehavior },
  now: Date = NOW,
  notices: Notice[] = [],
  exhausted: Exhausted[] = []
): { deps: TranscriptionDeps; calls: { a: number; b: number } } {
  const { transcribers, calls } = fakeTranscribers(behavior);
  return {
    deps: {
      db,
      schema: 'public',
      transcribers,
      now: () => now,
      notify: notice => notices.push(notice),
      onExhausted: e => exhausted.push(e)
    },
    calls
  };
}

const row = () => db('wa_messages').where({ id: 'A1' }).first();

describe('transcribeNext', () => {
  it('stores both transcriptions with model, text and language, and never calls a model again', async () => {
    await seedAudio();
    const first = deps({});
    expect(await transcribeNext(first.deps, 'acc1')).toEqual({ a: 'ok', b: 'ok' });

    expect(await row()).toMatchObject({
      transcription_a: { model: 'model-a-fake', text: 'text from A', language: null },
      transcription_b: { model: 'model-b-fake', text: 'text from B', language: 'en-us' },
      transcription_lease_until: null
    });

    const second = deps({});
    expect(await transcribeNext(second.deps, 'acc1')).toBeNull();
    expect(second.calls).toEqual({ a: 0, b: 0 });
  });

  it('when one model fails, the other is stored and the failed one is left without text, waiting 2 min', async () => {
    await seedAudio();
    const first = deps({ b: failing('provider returned 503') });
    expect(await transcribeNext(first.deps, 'acc1')).toEqual({ a: 'ok', b: 'failed' });

    const after = await row();
    expect(after.transcription_a.text).toBe('text from A');
    expect(after).toMatchObject({
      transcription_b: null,
      transcription_b_attempts: 1,
      transcription_b_error: 'provider returned 503'
    });
    expect(after.transcription_b_next_try_at).toEqual(new Date(NOW.getTime() + 2 * MIN));

    // While waiting it is not retried. After the wait, only the missing model runs.
    const early = deps({}, new Date(NOW.getTime() + MIN));
    expect(await transcribeNext(early.deps, 'acc1')).toBeNull();
    const due = deps({}, new Date(NOW.getTime() + 3 * MIN));
    expect(await transcribeNext(due.deps, 'acc1')).toEqual({ a: 'skipped', b: 'ok' });
    expect(due.calls).toEqual({ a: 0, b: 1 });
  });

  it('at the fifth failure it stops retrying and reports once, with chat and id and without the audio', async () => {
    await seedAudio();
    await db('wa_chats').insert({ slug: 'acc1', jid: CHAT, name: 'Alice Example', is_group: false });
    let now = NOW;
    const exhausted: Exhausted[] = [];
    const { transcribers, calls } = fakeTranscribers({ a: failing('boom') });
    for (let i = 0; i < 8; i += 1) {
      // Always past the longest wait (16 min).
      now = new Date(now.getTime() + 60 * MIN);
      await transcribeNext(
        { db, schema: 'public', transcribers, now: () => now, onExhausted: e => exhausted.push(e) },
        'acc1'
      );
    }
    expect(exhausted).toHaveLength(1);
    expect(exhaustedNotice(exhausted[0]!)).toEqual({
      code: 'transcription_exhausted',
      message: 'transcription A (a) gave up: Alice Example · A1 · boom',
      details: { account: 'acc1', slot: 'a', label: 'a', chat: 'Alice Example', id: 'A1', reason: 'boom' }
    });
    // B was stored in the first round; A was only tried 5 times.
    expect(calls.a).toBe(5);
    expect(calls.b).toBe(1);
    expect(await row()).toMatchObject({ transcription_a: null, transcription_a_attempts: 5 });
  });

  it('audio without speech (empty text) is not stored, is final at the first attempt and is not reported', async () => {
    await seedAudio();
    const exhausted: Exhausted[] = [];
    const { deps: d } = deps(
      { a: () => Promise.resolve({ model: 'm', text: '   \n', language: null }) },
      NOW,
      [],
      exhausted
    );
    expect(await transcribeNext(d, 'acc1')).toEqual({ a: 'failed', b: 'ok' });
    expect(exhausted).toEqual([]);
    expect(await row()).toMatchObject({
      transcription_a: null,
      transcription_a_attempts: 5,
      transcription_a_next_try_at: null,
      transcription_a_error: 'empty_transcript'
    });
  });

  it('an actionable permanent failure (not empty text) is reported as exhausted', async () => {
    await seedAudio();
    const exhausted: Exhausted[] = [];
    const { deps: d } = deps(
      { a: () => Promise.reject(new PermanentTranscriptionError('audio too long')) },
      NOW,
      [],
      exhausted
    );
    await transcribeNext(d, 'acc1');
    expect(exhausted).toEqual([expect.objectContaining({ slot: 'a', id: 'A1', reason: 'audio too long' })]);
  });

  it('a model out of credit counts no attempt, touches no columns, and notifies only when the transcriber asks', async () => {
    await seedAudio();
    const notices: Notice[] = [];
    const noCredit =
      (shouldNotify: boolean): FakeBehavior =>
      () =>
        Promise.reject(new TranscriberPausedError(shouldNotify));

    const first = deps({ b: noCredit(true) }, NOW, notices);
    expect(await transcribeNext(first.deps, 'acc1')).toEqual({ a: 'ok', b: 'paused' });
    const quiet = deps({ b: noCredit(false) }, NOW, notices);
    expect(await transcribeNext(quiet.deps, 'acc1')).toEqual({ a: 'skipped', b: 'paused' });

    expect(notices).toEqual([
      {
        code: 'transcriber_paused',
        message: 'transcription B paused: transcriber paused',
        details: { account: 'acc1', slot: 'b', reason: 'transcriber paused' }
      }
    ]);
    expect(await row()).toMatchObject({
      transcription_b: null,
      transcription_b_attempts: 0,
      transcription_b_error: null,
      transcription_b_next_try_at: null,
      transcription_lease_until: null
    });
  });

  it('a model without its key is not claimed and counts no attempts; the other one runs', async () => {
    await seedAudio();
    const { transcribers, calls } = fakeTranscribers({ bUnavailable: 'missing API key' });

    expect(await transcribeNext({ db, schema: 'public', transcribers, now: () => NOW }, 'acc1')).toEqual({
      a: 'ok',
      b: 'skipped'
    });
    expect(await transcribeNext({ db, schema: 'public', transcribers, now: () => NOW }, 'acc1')).toBeNull();

    expect(calls).toEqual({ a: 1, b: 0 });
    expect(await row()).toMatchObject({
      transcription_b: null,
      transcription_b_attempts: 0,
      transcription_b_error: null,
      transcription_b_next_try_at: null
    });
  });

  it('without transcribers nothing is claimed and the audio stays untranscribed', async () => {
    await seedAudio();
    const notices: Notice[] = [];
    const quiet = {
      db,
      schema: 'public',
      transcribers: {},
      now: () => NOW,
      notify: (n: Notice) => notices.push(n)
    };
    expect(await transcribeNext(quiet, 'acc1')).toBeNull();
    expect(notices).toEqual([]);
    expect(await row()).toMatchObject({
      transcription_a: null,
      transcription_a_attempts: 0,
      transcription_b: null,
      transcription_b_attempts: 0,
      transcription_lease_until: null
    });
  });

  it('with a single slot filled, the other stays empty and untouched, even on a forced manual run', async () => {
    await seedAudio();
    const { transcribers, calls } = fakeTranscribers();
    const onlyA = { db, schema: 'public', transcribers: { a: transcribers.a }, now: () => NOW };
    expect(await transcribeNext(onlyA, 'acc1')).toEqual({ a: 'ok', b: 'skipped' });
    expect(await transcribeNext(onlyA, 'acc1')).toBeNull();

    const key = { slug: 'acc1', chat_jid: CHAT, id: 'A1', from_me: false };
    const job = (await claimTranscriptionByKey(onlyA, key, NOW, true))!;
    expect(await transcribeJob(onlyA, job, true)).toEqual({ a: 'ok', b: 'skipped' });

    expect(calls).toEqual({ a: 2, b: 0 });
    expect(await row()).toMatchObject({
      transcription_a: { model: 'model-a-fake' },
      transcription_b: null,
      transcription_b_attempts: 0,
      transcription_b_error: null,
      transcription_lease_until: null
    });
  });

  it('if storing one model fails in the database, the lease is kept until the other one finishes', async () => {
    await seedAudio();
    let leaseWhileOtherRuns: unknown = 'not measured';
    const { transcribers } = fakeTranscribers({
      // jsonb rejects NUL: A's UPDATE fails in the database, not in the model.
      a: () => Promise.resolve({ model: 'm', text: 'with\u0000nul', language: null }),
      b: async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        leaseWhileOtherRuns = (await row()).transcription_lease_until;
        return { model: 'm', text: 'text from B', language: null };
      }
    });

    expect(await transcribeNext({ db, schema: 'public', transcribers, now: () => NOW }, 'acc1')).toEqual({
      a: 'failed',
      b: 'ok'
    });

    expect(leaseWhileOtherRuns).not.toBeNull();
    expect(await row()).toMatchObject({
      transcription_lease_until: null,
      transcription_b: { text: 'text from B' }
    });
  });

  it('a failure that retrying will not fix is final at once', async () => {
    await seedAudio();
    const { deps: d } = deps({
      a: () => Promise.reject(new PermanentTranscriptionError('audio longer than 10 min'))
    });
    await transcribeNext(d, 'acc1');
    expect(await row()).toMatchObject({ transcription_a_attempts: 5, transcription_a_next_try_at: null });
  });

  it('two workers at once never transcribe the same audio', async () => {
    await seedAudio();
    const slow: FakeBehavior = async () => {
      await new Promise(resolve => setTimeout(resolve, 100));
      return { model: 'm', text: 'text', language: null };
    };
    const { transcribers, calls } = fakeTranscribers({ a: slow, b: slow });

    const results = await Promise.all([
      transcribeNext({ db, schema: 'public', transcribers, now: () => NOW }, 'acc1'),
      transcribeNext({ db, schema: 'public', transcribers, now: () => NOW }, 'acc1')
    ]);

    expect(results.filter(r => r !== null)).toHaveLength(1);
    expect(calls).toEqual({ a: 1, b: 1 });
  });

  it('an expired lease (the bot died halfway) makes the audio available again', async () => {
    await seedAudio();
    expect(await claimNextTranscription(ctx(), 'acc1', NOW)).not.toBeNull();
    expect(await claimNextTranscription(ctx(), 'acc1', new Date(NOW.getTime() + 5 * MIN))).toBeNull();
    expect(await claimNextTranscription(ctx(), 'acc1', new Date(NOW.getTime() + 11 * MIN))).not.toBeNull();
  });

  it('only claims audio that is in the database and belongs to its account', async () => {
    await seedAudio({ id: 'NO-COPY', audio: null });
    await seedAudio({ id: 'OTHER-ACCOUNT', slug: 'acc2' });
    expect(await claimNextTranscription(ctx(), 'acc1', NOW)).toBeNull();
  });
});

/** Lets the lease renewal started by the timer finish (setTimeout is not faked). */
const queryFlushed = () => new Promise(resolve => setTimeout(resolve, 100));

describe('lease of a long audio', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }));
  afterEach(() => vi.useRealTimers());

  it('is renewed while a model keeps running, so nobody reclaims a 1 h audio; it is released at the end', async () => {
    await seedAudio();
    let current = NOW;
    let finishA!: () => void;
    const aRunning = new Promise<void>(resolve => (finishA = resolve));
    const { transcribers } = fakeTranscribers({
      a: async () => {
        await aRunning;
        return { model: 'model-a-fake', text: 'very long', language: null };
      }
    });
    const job = (await claimNextTranscription(ctx(), 'acc1', current))!;

    const running = transcribeJob({ db, schema: 'public', transcribers, now: () => current }, job);
    // 25 min go by: without renewal, the original 10-minute lease would be long gone.
    for (let minute = 0; minute < 25; minute += 1) {
      current = new Date(current.getTime() + MIN);
      await vi.advanceTimersByTimeAsync(MIN);
      // Each renewal finishes before the clock moves on: otherwise, on a slow CI,
      // updates pile up in flight, land out of order and the lease goes backwards.
      await queryFlushed();
    }
    expect((await row()).transcription_lease_until.getTime()).toBeGreaterThan(current.getTime());
    expect(await claimNextTranscription(ctx(), 'acc1', current)).toBeNull();

    finishA();
    await running;
    expect((await row()).transcription_lease_until).toBeNull();
  });

  it('does not revive a lease that already expired (the process stalled over 10 min)', async () => {
    await seedAudio();
    let current = NOW;
    let finishA!: () => void;
    const aRunning = new Promise<void>(resolve => (finishA = resolve));
    const { transcribers } = fakeTranscribers({
      a: async () => {
        await aRunning;
        return { model: 'model-a-fake', text: 'text', language: null };
      }
    });
    const job = (await claimNextTranscription(ctx(), 'acc1', current))!;
    const running = transcribeJob({ db, schema: 'public', transcribers, now: () => current }, job);

    // The clock jumps 11 min before the first renewal runs (at ~3 min).
    current = new Date(NOW.getTime() + 11 * MIN);
    await vi.advanceTimersByTimeAsync(4 * MIN);
    await queryFlushed();

    expect((await row()).transcription_lease_until.getTime()).toBe(NOW.getTime() + 10 * MIN);
    finishA();
    await running;
  });
});

describe('ensureAudioInDb', () => {
  const KEY = { slug: 'acc1', chat_jid: '15550100001@s.whatsapp.net', id: 'AUDIO-2', from_me: false };
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ensure-audio-'));
    await db('wa_messages').insert({
      ...KEY,
      ts: NOW,
      type: 'audio',
      mime: 'audio/ogg',
      media_status: 'downloaded',
      raw: JSON.stringify({})
    });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const stored = async () => (await db('wa_messages').where(KEY).first('audio')) as { audio: Buffer | null };

  it('if the database already has the audio, the disk is not touched', async () => {
    await db('wa_messages')
      .where(KEY)
      .update({ audio: Buffer.from('in-db') });
    await ensureAudioInDb(ctx(), KEY, join(dir, 'does-not-exist.ogg'));
    expect((await stored()).audio?.toString()).toBe('in-db');
  });

  it('if it is only on disk, it is loaded into the database', async () => {
    const path = join(dir, 'audio-2.ogg');
    await writeFile(path, 'from-disk');
    await ensureAudioInDb(ctx(), KEY, path);
    expect((await stored()).audio?.toString()).toBe('from-disk');
  });

  it('with no audio in the database or on disk it throws audio_missing with the id and the path', async () => {
    const path = join(dir, 'missing.ogg');
    await expect(ensureAudioInDb(ctx(), KEY, path)).rejects.toMatchObject({
      code: 'audio_missing',
      details: { id: 'AUDIO-2', path }
    });
  });
});
