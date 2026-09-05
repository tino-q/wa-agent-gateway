import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { drainMediaQueue, type DrainDeps } from './drainer.ts';
import { claimMediaJobs, requeueFailedMedia, requeueMedia, type MediaJob } from './store.ts';
import { testDbConnection } from './test-db.ts';

// The alternate-name suffix is random; one test pins it to exhaust the tries.
const random = vi.hoisted(() => ({ next: null as (() => Buffer) | null }));
vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomBytes: (size: number) => random.next?.() ?? actual.randomBytes(size) };
});

let db: Knex;
const ctx = () => ({ db, schema: 'public' });
let base: string;
let root: string;

const NOW = new Date('2026-09-05T10:00:00.000Z');
const CHAT = '15550100001@s.whatsapp.net';

beforeAll(async () => {
  db = knex({
    client: 'pg',
    connection: testDbConnection(),
    pool: { min: 1, max: 3 }
  });
  base = await mkdtemp(join(tmpdir(), 'wa-media-'));
});

afterAll(async () => {
  await db.destroy();
  await rm(base, { recursive: true, force: true });
});

beforeEach(async () => {
  await db('wa_messages').del();
  await db('wa_events').del();
  root = await mkdtemp(join(base, 'root-'));
  random.next = null;
});

async function seedMedia(overrides: Record<string, unknown> = {}): Promise<void> {
  await db('wa_messages').insert({
    slug: 'acc1',
    chat_jid: CHAT,
    id: 'DOC1',
    from_me: false,
    ts: NOW,
    type: 'document',
    mime: 'application/pdf',
    filename: 'party.pdf',
    media_status: 'pending',
    raw: JSON.stringify({ key: { id: 'DOC1' } }),
    ...overrides
  });
}

function deps(download: DrainDeps['download'], log?: (m: string) => void): DrainDeps {
  return { db, schema: 'public', slug: 'acc1', root, download, now: () => NOW, log };
}

describe('drainMediaQueue', () => {
  it('downloads the file, writes it to disk and leaves the row downloaded', async () => {
    await seedMedia();
    const result = await drainMediaQueue(deps(() => Promise.resolve(Buffer.from('%PDF-1.4'))));

    expect(result).toEqual({ downloaded: 1, failed: 0 });
    const row = await db('wa_messages').where({ id: 'DOC1' }).first();
    expect(row).toMatchObject({
      media_status: 'downloaded',
      media_path: 'acc1/15550100001/DOC1-party.pdf',
      media_error: null,
      media_next_try_at: null
    });
    expect(row.size).toBe('8');
    expect(await readFile(join(root, row.media_path), 'utf8')).toBe('%PDF-1.4');
    expect(await readdir(join(root, 'acc1/15550100001'))).toEqual(['DOC1-party.pdf']);
  });

  it('an audio file also goes to the database; a photo only to disk', async () => {
    await seedMedia({ id: 'VOICE', type: 'audio', mime: 'audio/ogg; codecs=opus', filename: null });
    await seedMedia({ id: 'PHOTO', type: 'image', mime: 'image/jpeg', filename: null });
    await drainMediaQueue(deps(() => Promise.resolve(Buffer.from('bytes'))));

    const voice = await db('wa_messages').where({ id: 'VOICE' }).first();
    expect(voice.audio.toString()).toBe('bytes');
    expect(await readFile(join(root, voice.media_path), 'utf8')).toBe('bytes');
    expect((await db('wa_messages').where({ id: 'PHOTO' }).first()).audio).toBeNull();
  });

  it('a 404 from the CDN is never retried again, and is logged', async () => {
    await seedMedia();
    const result = await drainMediaQueue(
      deps(() => Promise.reject(Object.assign(new Error('gone'), { status: 404 })))
    );

    expect(result).toEqual({ downloaded: 0, failed: 1 });
    const row = await db('wa_messages').where({ id: 'DOC1' }).first();
    expect(row).toMatchObject({ media_status: 'failed_permanent', media_next_try_at: null });
    const event = await db('wa_events').where({ type: 'media_error' }).first();
    expect(event.metadata).toMatchObject({ id: 'DOC1' });
  });

  it('a transient error goes back to the queue with backoff, without an event', async () => {
    await seedMedia();
    await drainMediaQueue(deps(() => Promise.reject(new Error('socket hang up'))));

    const row = await db('wa_messages').where({ id: 'DOC1' }).first();
    expect(row.media_status).toBe('failed_retryable');
    expect(row.media_attempts).toBe(1);
    expect(new Date(row.media_next_try_at).getTime()).toBe(NOW.getTime() + 5 * 60 * 1000);
    expect(await db('wa_events').where({ type: 'media_error' }).count({ n: '*' })).toEqual([{ n: '0' }]);
  });

  it('a retryable row is not touched until its time comes', async () => {
    await seedMedia({
      media_status: 'failed_retryable',
      media_next_try_at: new Date(NOW.getTime() + 60_000)
    });
    const download = vi.fn(() => Promise.resolve(Buffer.from('x')));
    expect(await drainMediaQueue(deps(download))).toEqual({ downloaded: 0, failed: 0 });
    expect(download).not.toHaveBeenCalled();
  });

  it('does not touch what is already downloaded or permanently failed', async () => {
    await seedMedia({ id: 'OK', media_status: 'downloaded' });
    await seedMedia({ id: 'DEAD', media_status: 'failed_permanent' });
    const download = vi.fn(() => Promise.resolve(Buffer.from('x')));
    await drainMediaQueue(deps(download));
    expect(download).not.toHaveBeenCalled();
  });

  it('drains several batches until the queue is empty', async () => {
    for (let i = 0; i < 5; i += 1) {
      await seedMedia({ id: `DOC${i}`, ts: new Date(NOW.getTime() - i * 1000) });
    }
    const result = await drainMediaQueue(
      deps(() => Promise.resolve(Buffer.from('x'))),
      {
        batchSize: 2,
        concurrency: 2
      }
    );
    expect(result).toEqual({ downloaded: 5, failed: 0 });
    expect(await db('wa_messages').where({ media_status: 'pending' }).count({ n: '*' })).toEqual([
      { n: '0' }
    ]);
  });

  it.each(['default', 'nested-loop'] as const)('respects the cap on batches per run (%s)', async plan => {
    for (let i = 0; i < 5; i += 1) {
      await seedMedia({ id: `DOC${i}`, ts: new Date(NOW.getTime() - i * 1000) });
    }
    const result = await db.transaction(async trx => {
      // Exercise a legal planner choice that used to re-evaluate the batch subquery.
      if (plan === 'nested-loop') {
        await trx.raw('set local enable_hashjoin = off');
        await trx.raw('set local enable_mergejoin = off');
        await trx.raw('set local enable_material = off');
      }
      return drainMediaQueue(
        { ...deps(() => Promise.resolve(Buffer.from('x'))), db: trx },
        { batchSize: 2, maxBatches: 1, concurrency: 1 }
      );
    });
    expect(result.downloaded).toBe(2);
    expect(await db('wa_messages').where({ media_status: 'pending' }).count({ n: '*' })).toEqual([
      { n: '3' }
    ]);
  });

  it('starts with the newest: old media is no longer on the CDN', async () => {
    await seedMedia({ id: 'OLD', ts: new Date('2024-01-01T00:00:00Z') });
    await seedMedia({ id: 'NEW', ts: NOW });
    const downloaded: string[] = [];
    await drainMediaQueue(
      deps(job => {
        downloaded.push(job.id);
        return Promise.resolve(Buffer.from('x'));
      }),
      { batchSize: 1, concurrency: 1 }
    );
    expect(downloaded).toEqual(['NEW', 'OLD']);
  });

  it('a hostile filename does not write outside the chat folder', async () => {
    await seedMedia({ filename: '../../../../tmp/pwned.pdf' });
    await drainMediaQueue(deps(() => Promise.resolve(Buffer.from('x'))));
    const row = await db('wa_messages').where({ id: 'DOC1' }).first();
    expect(row.media_path).toBe('acc1/15550100001/DOC1-pwned.pdf');
  });

  it('two messages that map to the same path keep two files, each row with its own', async () => {
    // id `X-a` + `b.pdf` and id `X` + `a-b.pdf` both give `X-a-b.pdf`.
    await seedMedia({ id: 'X-a', filename: 'b.pdf', ts: NOW });
    await seedMedia({ id: 'X', filename: 'a-b.pdf', ts: new Date(NOW.getTime() - 1000) });
    const result = await drainMediaQueue(
      deps(job => Promise.resolve(Buffer.from(`bytes of ${job.id}`))),
      {
        concurrency: 1
      }
    );

    expect(result).toEqual({ downloaded: 2, failed: 0 });
    const first = await db('wa_messages').where({ id: 'X-a' }).first();
    const second = await db('wa_messages').where({ id: 'X' }).first();
    expect(first.media_path).toBe('acc1/15550100001/X-a-b.pdf');
    expect(second.media_path).toMatch(/^acc1\/15550100001\/X~[0-9a-f]{8}-a-b\.pdf$/);
    expect(await readFile(join(root, first.media_path), 'utf8')).toBe('bytes of X-a');
    expect(await readFile(join(root, second.media_path), 'utf8')).toBe('bytes of X');
  });

  it('downloading the same row again with the same bytes reuses the file, untouched', async () => {
    await seedMedia();
    const download = () => Promise.resolve(Buffer.from('%PDF-1.4'));
    await drainMediaQueue(deps(download));
    const file = join(root, 'acc1/15550100001/DOC1-party.pdf');
    const old = new Date('2026-01-01T00:00:00Z');
    await utimes(file, old, old);
    await requeueMedia(ctx(), 'acc1', 'DOC1');
    await drainMediaQueue(deps(download));

    expect(await readdir(join(root, 'acc1/15550100001'))).toEqual(['DOC1-party.pdf']);
    const row = await db('wa_messages').where({ id: 'DOC1' }).first();
    expect(row).toMatchObject({ media_status: 'downloaded', media_path: 'acc1/15550100001/DOC1-party.pdf' });
    expect((await stat(file)).mtime).toEqual(old);
  });

  it('two messages with the same path and the same bytes share the file', async () => {
    await seedMedia({ id: 'X-a', filename: 'b.pdf', ts: NOW });
    await seedMedia({ id: 'X', filename: 'a-b.pdf', ts: new Date(NOW.getTime() - 1000) });
    await drainMediaQueue(
      deps(() => Promise.resolve(Buffer.from('same bytes'))),
      { concurrency: 1 }
    );

    expect(await readdir(join(root, 'acc1/15550100001'))).toEqual(['X-a-b.pdf']);
    const paths = (await db('wa_messages').whereIn('id', ['X-a', 'X']).select('media_path')).map(
      r => r.media_path
    );
    expect(paths).toEqual(['acc1/15550100001/X-a-b.pdf', 'acc1/15550100001/X-a-b.pdf']);
  });

  it('a file already on disk is never overwritten', async () => {
    const existing = join(root, 'acc1/15550100001/DOC1-party.pdf');
    await mkdir(dirname(existing), { recursive: true });
    await writeFile(existing, 'the other message');
    const old = new Date('2026-01-01T00:00:00Z');
    await utimes(existing, old, old);
    await seedMedia();
    await drainMediaQueue(deps(() => Promise.resolve(Buffer.from('%PDF-1.4'))));

    expect(await readFile(existing, 'utf8')).toBe('the other message');
    expect((await stat(existing)).mtime).toEqual(old);
    const row = await db('wa_messages').where({ id: 'DOC1' }).first();
    expect(row).toMatchObject({ media_status: 'downloaded' });
    expect(row.media_path).toMatch(/^acc1\/15550100001\/DOC1~[0-9a-f]{8}-party\.pdf$/);
    expect(await readFile(join(root, row.media_path), 'utf8')).toBe('%PDF-1.4');
  });

  it('the alternate name stays in the chat folder, even with a hostile id and filename', async () => {
    await seedMedia({ id: '../../up', filename: '../../../tmp/pwned.pdf' });
    await mkdir(join(root, 'acc1/15550100001'), { recursive: true });
    await writeFile(join(root, 'acc1/15550100001/______up-pwned.pdf'), 'taken');
    await drainMediaQueue(deps(() => Promise.resolve(Buffer.from('x'))));

    const row = await db('wa_messages').where({ id: '../../up' }).first();
    expect(row.media_path).toMatch(/^acc1\/15550100001\/______up~[0-9a-f]{8}-pwned\.pdf$/);
    expect(relative(join(root, 'acc1/15550100001'), join(root, row.media_path))).not.toContain('/');
  });

  it('a taken name with the same size but other bytes is kept; the download goes to an alternate', async () => {
    const existing = join(root, 'acc1/15550100001/DOC1-party.pdf');
    await mkdir(dirname(existing), { recursive: true });
    await writeFile(existing, 'ABCDEFGH');
    await seedMedia();
    await drainMediaQueue(deps(() => Promise.resolve(Buffer.from('%PDF-1.4'))));

    expect(await readFile(existing, 'utf8')).toBe('ABCDEFGH');
    const row = await db('wa_messages').where({ id: 'DOC1' }).first();
    expect(row.media_path).toMatch(/^acc1\/15550100001\/DOC1~[0-9a-f]{8}-party\.pdf$/);
    expect(await readFile(join(root, row.media_path), 'utf8')).toBe('%PDF-1.4');
  });

  it('a preferred path that cannot be read as a file counts as different', async () => {
    const taken = join(root, 'acc1/15550100001/DOC1-party.pdf');
    await mkdir(taken, { recursive: true });
    // Same size as the directory entry, so only the failed read can tell them apart.
    const data = Buffer.alloc((await stat(taken)).size, 1);
    await seedMedia();
    await drainMediaQueue(deps(() => Promise.resolve(data)));

    const row = await db('wa_messages').where({ id: 'DOC1' }).first();
    expect(row).toMatchObject({ media_status: 'downloaded' });
    expect(row.media_path).toMatch(/^acc1\/15550100001\/DOC1~[0-9a-f]{8}-party\.pdf$/);
    expect((await readFile(join(root, row.media_path))).equals(data)).toBe(true);
  });

  it('tries up to five alternate names', async () => {
    let n = 0;
    random.next = () => Buffer.from([0, 0, 0, (n += 1)]);
    const folder = join(root, 'acc1/15550100001');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'DOC1-party.pdf'), 'taken');
    for (const i of [1, 2, 3, 4]) {
      await writeFile(join(folder, `DOC1~0000000${i}-party.pdf`), `taken ${i}`);
    }
    await seedMedia();
    await drainMediaQueue(deps(() => Promise.resolve(Buffer.from('%PDF-1.4'))));

    const row = await db('wa_messages').where({ id: 'DOC1' }).first();
    expect(row).toMatchObject({
      media_status: 'downloaded',
      media_path: 'acc1/15550100001/DOC1~00000005-party.pdf'
    });
  });

  it('when every alternate name is taken it is a retryable media failure', async () => {
    random.next = () => Buffer.from('0badcafe', 'hex');
    const folder = join(root, 'acc1/15550100001');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'DOC1-party.pdf'), 'taken');
    await writeFile(join(folder, 'DOC1~0badcafe-party.pdf'), 'taken too');
    await seedMedia();
    const result = await drainMediaQueue(deps(() => Promise.resolve(Buffer.from('x'))));

    expect(result).toEqual({ downloaded: 0, failed: 1 });
    const row = await db('wa_messages').where({ id: 'DOC1' }).first();
    expect(row).toMatchObject({ media_status: 'failed_retryable', media_path: null });
    expect(row.media_error).toContain('EEXIST');
    expect((await readdir(folder)).sort()).toEqual(['DOC1-party.pdf', 'DOC1~0badcafe-party.pdf']);
  });

  it('logs the failure so it shows up in the process log', async () => {
    await seedMedia();
    const log = vi.fn();
    await drainMediaQueue(deps(() => Promise.reject(new Error('boom')), log));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('failed_retryable'));
  });
});

describe('claimMediaJobs', () => {
  it('counts the attempt and sets a lease so a crash does not leave the row claimed', async () => {
    await seedMedia();
    const jobs: MediaJob[] = await claimMediaJobs(ctx(), 'acc1', 5, NOW);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: 'DOC1', media_attempts: 1, filename: 'party.pdf' });

    // Claimed: a second drainer does not take it.
    expect(await claimMediaJobs(ctx(), 'acc1', 5, NOW)).toHaveLength(0);
    // Once the lease expires, it is available again.
    expect(await claimMediaJobs(ctx(), 'acc1', 5, new Date(NOW.getTime() + 11 * 60 * 1000))).toHaveLength(1);
  });

  it('takes pending and retryable rows, nothing else', async () => {
    await seedMedia({ id: 'EN1', media_status: 'pending' });
    await seedMedia({ id: 'EN2', media_status: 'failed_retryable' });
    await seedMedia({ id: 'EN3', media_status: 'downloaded' });
    await seedMedia({ id: 'EN4', media_status: 'failed_permanent' });
    expect((await claimMediaJobs(ctx(), 'acc1', 5, NOW)).map(j => j.id).sort()).toEqual(['EN1', 'EN2']);
  });

  it('does not cross accounts', async () => {
    await seedMedia();
    expect(await claimMediaJobs(ctx(), 'acc2', 5, NOW)).toHaveLength(0);
  });
});

describe('requeueMedia', () => {
  it('requeues a dead media file, with the counter at zero', async () => {
    await seedMedia({ media_status: 'failed_permanent', media_attempts: 6, media_error: 'gone' });
    expect(await requeueMedia(ctx(), 'acc1', 'DOC1')).toBe(1);
    const row = await db('wa_messages').where({ id: 'DOC1' }).first();
    expect(row).toMatchObject({ media_status: 'pending', media_attempts: 0, media_error: null });
  });

  it('a failed download goes back to the queue; a pending one is left alone', async () => {
    const key = (id: string) => ({ slug: 'acc1', chat_jid: CHAT, id, from_me: false });
    await seedMedia({ id: 'F1', media_status: 'failed_permanent', media_attempts: 6 });
    await seedMedia({ id: 'F2', media_status: 'failed_retryable', media_attempts: 2 });
    await seedMedia({ id: 'P1', media_status: 'pending', media_next_try_at: NOW });
    for (const id of ['F1', 'F2']) {
      expect(await requeueFailedMedia(ctx(), key(id))).toBe(1);
    }
    expect(await requeueFailedMedia(ctx(), key('P1'))).toBe(0);
    expect(await db('wa_messages').where({ id: 'P1' }).first()).toMatchObject({ media_next_try_at: NOW });
  });

  it('a message without media cannot be queued', async () => {
    await seedMedia({ id: 'TEXT', type: 'text', media_status: null, mime: null, filename: null });
    expect(await requeueMedia(ctx(), 'acc1', 'TEXT')).toBe(0);
    expect(await requeueMedia(ctx(), 'acc1', 'MISSING')).toBe(0);
  });
});
