/**
 * The media download queue. It runs in the bot's process but decoupled from
 * ingest: a row comes in `pending` in microseconds and the file is downloaded
 * later, with bounded concurrency.
 *
 * **Why bounded:** thousands of downloads in a burst from a freshly linked
 * datacenter IP is the most ban-prone thing in the whole design. Better slow.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { CoreDb } from './db.ts';
import { DEFAULT_MEDIA_NAMES, mediaFailure, mediaFileName, mediaRelPath, type MediaNames } from './media.ts';
import { claimMediaJobs, logEvent, markMediaDownloaded, markMediaFailed, type MediaJob } from './store.ts';

export type MediaDownloader = (job: MediaJob) => Promise<Buffer>;

export interface DrainDeps extends CoreDb {
  slug: string;
  /** Media root on disk. */
  root: string;
  download: MediaDownloader;
  now: () => Date;
  log?: (message: string) => void;
  /** Default `DEFAULT_MEDIA_NAMES`. */
  names?: MediaNames;
}

export interface DrainOptions {
  concurrency?: number;
  batchSize?: number;
  /** Cap on batches per run: draining a years-long backlog is spread over
   *  several passes instead of hogging the process. */
  maxBatches?: number;
}

export interface DrainResult {
  downloaded: number;
  failed: number;
}

async function pool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const runners = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      await worker(item);
    }
  });
  await Promise.all(runners);
}

/** How many alternate names are tried when the preferred one is taken. */
const ALTERNATE_NAME_TRIES = 5;

/**
 * `<id>~<8 random hex>-<file>`, in the same folder. The name can coincide with
 * another message's path (the file name may carry a `~`: id `AB` + file
 * `CD~0badcafe-f.pdf` has as its preferred path the alternate of id `AB-CD` +
 * `f.pdf`). What prevents overwriting is the exclusive creation, not the name.
 */
function alternateRelPath(job: MediaJob, preferred: string, names: MediaNames): string {
  // The file part exactly as `mediaFileName` builds it, behind a one-letter id.
  const file = mediaFileName({ ...job, id: 'x' }, names).slice(2);
  const name = basename(preferred);
  const id = name.slice(0, name.length - file.length - 1);
  return join(dirname(preferred), `${id}~${randomBytes(4).toString('hex')}-${file}`);
}

const isTaken = (err: unknown): boolean => (err as NodeJS.ErrnoException | null)?.code === 'EEXIST';

/** Whether the file at `path` already holds exactly `data`. A different size
 *  is different without reading it; unreadable counts as different. */
async function holdsSameBytes(path: string, data: Buffer): Promise<boolean> {
  try {
    if ((await stat(path)).size !== data.length) {
      return false;
    }
    return (await readFile(path)).equals(data);
  } catch {
    return false;
  }
}

/**
 * Writes the file without ever replacing one already on disk, and returns the
 * relative path where it landed. The id and the file name are chosen by the
 * sender, so two different messages can map to the same path (id `X-a` +
 * `b.pdf` vs id `X` + `a-b.pdf`, the same id incoming and outgoing, ids the
 * sanitizing makes equal). A taken name that already holds these exact bytes
 * is reused untouched: it is the same file (a re-download after `get`, or two
 * messages with the same content). One holding anything else — another
 * message's file, a half-written one — is kept, and this one goes under an
 * alternate name.
 */
async function writeNewFile(deps: DrainDeps, job: MediaJob, data: Buffer): Promise<string> {
  const names = deps.names ?? DEFAULT_MEDIA_NAMES;
  const preferred = mediaRelPath(job, names);
  await mkdir(dirname(join(deps.root, preferred)), { recursive: true });
  let relPath = preferred;
  for (let attempt = 0; ; attempt += 1) {
    const absPath = join(deps.root, relPath);
    try {
      await writeFile(absPath, data, { flag: 'wx' });
      return relPath;
    } catch (err) {
      if (!isTaken(err)) {
        throw err;
      }
      if (await holdsSameBytes(absPath, data)) {
        return relPath;
      }
      if (attempt === ALTERNATE_NAME_TRIES) {
        throw err;
      }
      relPath = alternateRelPath(job, preferred, names);
    }
  }
}

async function downloadOne(deps: DrainDeps, job: MediaJob, result: DrainResult): Promise<void> {
  const key = { slug: job.slug, chat_jid: job.chat_jid, id: job.id, from_me: job.from_me };
  try {
    const data = await deps.download(job);
    const relPath = await writeNewFile(deps, job, data);
    await markMediaDownloaded(deps, key, relPath, data.length, job.mime?.startsWith('audio/') ? data : null);
    result.downloaded += 1;
  } catch (err) {
    const failure = mediaFailure(err, job.media_attempts);
    await markMediaFailed(deps, key, failure, job.media_attempts, deps.now());
    result.failed += 1;
    // Only permanent failures leave an event: a retryable one is noise — it is
    // retried on its own and the queue state is visible in the status report.
    if (failure.status === 'failed_permanent') {
      await logEvent(deps, {
        slug: job.slug,
        type: 'media_error',
        chatJid: job.chat_jid,
        metadata: { id: job.id, reason: failure.reason }
      });
    }
    deps.log?.(`media ${job.id}: ${failure.status} — ${failure.reason}`);
  }
}

export async function drainMediaQueue(deps: DrainDeps, options: DrainOptions = {}): Promise<DrainResult> {
  const concurrency = options.concurrency ?? 3;
  const batchSize = options.batchSize ?? 8;
  const maxBatches = options.maxBatches ?? 25;
  const result: DrainResult = { downloaded: 0, failed: 0 };

  for (let batch = 0; batch < maxBatches; batch += 1) {
    const jobs = await claimMediaJobs(deps, deps.slug, batchSize, deps.now());
    if (jobs.length === 0) {
      return result;
    }
    await pool(jobs, concurrency, job => downloadOne(deps, job, result));
  }
  return result;
}
