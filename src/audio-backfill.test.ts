import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import knex, { type Knex } from 'knex';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { audioBackfill } from './audio-backfill.ts';
import { failing, fakeTranscribers } from './fake-transcribers.ts';
import { TranscriberPausedError } from './transcriber.ts';
import { testDbConnection } from './test-db.ts';

let db: Knex;
let mediaDir: string;

const NOW = new Date('2026-11-14T10:00:00.000Z');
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
  mediaDir = await mkdtemp(join(tmpdir(), 'wa-backfill-'));
  await db('wa_messages').del();
});

afterEach(async () => {
  await rm(mediaDir, { recursive: true, force: true });
});

async function seedAudio(id: string, overrides: Record<string, unknown> = {}, file?: string): Promise<void> {
  await db('wa_messages').insert({
    slug: 'acc1',
    chat_jid: CHAT,
    id,
    from_me: false,
    ts: NOW,
    type: 'audio',
    mime: 'audio/ogg',
    media_status: 'downloaded',
    media_path: `acc1/${id}.ogg`,
    raw: JSON.stringify({}),
    ...overrides
  });
  if (file !== undefined) {
    await mkdir(join(mediaDir, 'acc1'), { recursive: true });
    await writeFile(join(mediaDir, 'acc1', `${id}.ogg`), file);
  }
}

describe('audioBackfill', () => {
  it('loads what is on disk, transcribes and reports; a second run neither duplicates nor transcribes again', async () => {
    await seedAudio('ON-DISK-1', {}, 'ogg one');
    await seedAudio('ON-DISK-2', {}, 'ogg two');
    await seedAudio('NO-FILE'); // media_path points to a file that does not exist
    await seedAudio('ALREADY-THERE', { audio: Buffer.from('there') }, 'there');
    await seedAudio('PHOTO', { type: 'image', mime: 'image/jpeg' }, 'jpg');
    const first = fakeTranscribers();

    const summary = await audioBackfill({
      db,
      schema: 'public',
      mediaDir,
      transcribers: first.transcribers,
      now: () => NOW
    });

    expect(summary).toEqual({
      loaded: 2,
      alreadyStored: 1,
      shaMismatch: 0,
      fileMissing: 1,
      transcribed: { a: 3, b: 3 },
      failed: { a: 0, b: 0 },
      paused: { a: false, b: false }
    });
    expect(first.calls).toEqual({ a: 3, b: 3 });
    expect((await db('wa_messages').where({ id: 'ON-DISK-1' }).first()).audio.toString()).toBe('ogg one');
    expect((await db('wa_messages').where({ id: 'PHOTO' }).first()).audio).toBeNull();

    const second = fakeTranscribers();
    const again = await audioBackfill({
      db,
      schema: 'public',
      mediaDir,
      transcribers: second.transcribers,
      now: () => NOW
    });

    expect(second.calls).toEqual({ a: 0, b: 0 });
    expect(again).toMatchObject({
      loaded: 0,
      alreadyStored: 3,
      fileMissing: 1,
      transcribed: { a: 0, b: 0 }
    });
  });

  it('counts failures per model without stopping the other one, and honours the account filter', async () => {
    await seedAudio('ACC1', {}, 'ogg');
    await seedAudio('ACC2', { slug: 'acc2' });
    const { transcribers } = fakeTranscribers({ b: failing('provider returned 503') });

    const summary = await audioBackfill(
      { db, schema: 'public', mediaDir, transcribers, now: () => NOW },
      'acc1'
    );

    expect(summary).toMatchObject({ transcribed: { a: 1, b: 0 }, failed: { a: 0, b: 1 } });
    expect(await db('wa_messages').where({ id: 'ACC2' }).first()).toMatchObject({ audio: null });
  });

  it('when B runs out of credit it goes on with A, counts no failures for B and reports it', async () => {
    await seedAudio('A1', {}, 'ogg');
    const { transcribers } = fakeTranscribers({ b: () => Promise.reject(new TranscriberPausedError(false)) });

    const summary = await audioBackfill({ db, schema: 'public', mediaDir, transcribers, now: () => NOW });

    expect(summary).toMatchObject({
      transcribed: { a: 1, b: 0 },
      failed: { b: 0 },
      paused: { b: true }
    });
    expect((await db('wa_messages').where({ id: 'A1' }).first()).transcription_b_attempts).toBe(0);
  });

  it('reports progress every 50 audios as data, per phase', async () => {
    for (let i = 0; i < 100; i += 1) {
      await seedAudio(`P${i}`, {}, i < 50 ? `ogg ${i}` : undefined);
    }
    const progress: unknown[] = [];

    await audioBackfill({
      db,
      schema: 'public',
      mediaDir,
      transcribers: fakeTranscribers().transcribers,
      now: () => NOW,
      onProgress: p => progress.push(p)
    });

    expect(progress).toEqual([
      { phase: 'load', done: 50, total: 100 },
      { phase: 'load', done: 100, total: 100 },
      { phase: 'transcription', done: 50 }
    ]);
  });
});
