/**
 * Audio backfill: loads into `wa_messages.audio` the audio files that were
 * already on disk and transcribes whatever is missing with both models.
 *
 * Idempotent: it only loads what is not in the database yet and only calls a
 * model when that transcription is missing (with the same lease and retries as
 * the worker), so running it twice neither duplicates nor pays twice.
 */
import { join } from 'node:path';
import { table, type CoreDb } from './db.ts';
import {
  availableSlots,
  claimNextTranscription,
  loadAudioFromDisk,
  transcribeJob,
  type Slot,
  type TranscriptionDeps
} from './transcription.ts';

const SLOTS: readonly Slot[] = ['a', 'b'];

const PROGRESS_EVERY = 50;

/** Progress every 50 audios: the caller words it. Loading knows the total;
 *  transcription claims one audio at a time and does not. */
export type BackfillProgress =
  | { phase: 'load'; done: number; total: number }
  | { phase: 'transcription'; done: number };

export interface BackfillDeps extends TranscriptionDeps {
  /** Root of the media on disk: `media_path` is relative to it. */
  mediaDir: string;
  onProgress?: (progress: BackfillProgress) => void;
}

export interface BackfillSummary {
  /** Audio copied from disk into the database. */
  loaded: number;
  alreadyStored: number;
  /** Copied wrong (sha256 differs): left unloaded. */
  shaMismatch: number;
  fileMissing: number;
  /** Per model slot. */
  transcribed: Record<Slot, number>;
  failed: Record<Slot, number>;
  /** The model was paused during the run: the rest was skipped. */
  paused: Record<Slot, boolean>;
}

interface AudioRow {
  slug: string;
  chat_jid: string;
  id: string;
  from_me: boolean;
  media_path: string;
  in_db: boolean;
}

async function audioRows(ctx: CoreDb, slug: string | undefined): Promise<AudioRow[]> {
  const q = table(ctx, 'wa_messages')
    .where('mime', 'like', 'audio/%')
    .whereNotNull('media_path')
    .select('slug', 'chat_jid', 'id', 'from_me', 'media_path', ctx.db.raw('audio is not null as in_db'))
    .orderBy('ts', 'desc');
  return (await (slug ? q.where({ slug }) : q)) as AudioRow[];
}

async function loadFromDisk(deps: BackfillDeps, slug: string | undefined, summary: BackfillSummary) {
  const rows = await audioRows(deps, slug);
  let seen = 0;
  for (const row of rows) {
    seen += 1;
    if (row.in_db) {
      summary.alreadyStored += 1;
    } else {
      const key = { slug: row.slug, chat_jid: row.chat_jid, id: row.id, from_me: row.from_me };
      const result = await loadAudioFromDisk(deps, key, join(deps.mediaDir, row.media_path));
      const counter = { loaded: 'loaded', sha_mismatch: 'shaMismatch', missing: 'fileMissing' } as const;
      summary[counter[result]] += 1;
      if (result !== 'loaded') {
        deps.log?.(`backfill ${row.id}: ${result}`);
      }
    }
    if (seen % PROGRESS_EVERY === 0) {
      deps.onProgress?.({ phase: 'load', done: seen, total: rows.length });
    }
  }
}

async function transcribeMissing(deps: BackfillDeps, slugs: string[], summary: BackfillSummary) {
  let done = 0;
  for (const slug of slugs) {
    // Available models are checked on every claim: if one is paused halfway
    // through, the rest of the run goes on with the other one only.
    const claim = () => claimNextTranscription(deps, slug, deps.now(), availableSlots(deps.transcribers));
    for (let job = await claim(); job; ) {
      const outcome = await transcribeJob(deps, job);
      for (const slot of SLOTS) {
        summary.transcribed[slot] += outcome[slot] === 'ok' ? 1 : 0;
        summary.failed[slot] += outcome[slot] === 'failed' ? 1 : 0;
        summary.paused[slot] ||= outcome[slot] === 'paused';
      }
      done += 1;
      if (done % PROGRESS_EVERY === 0) {
        deps.onProgress?.({ phase: 'transcription', done });
      }
      job = await claim();
    }
  }
}

export async function audioBackfill(deps: BackfillDeps, slug?: string): Promise<BackfillSummary> {
  const summary: BackfillSummary = {
    loaded: 0,
    alreadyStored: 0,
    shaMismatch: 0,
    fileMissing: 0,
    transcribed: { a: 0, b: 0 },
    failed: { a: 0, b: 0 },
    paused: { a: false, b: false }
  };
  await loadFromDisk(deps, slug, summary);
  const slugs = slug
    ? [slug]
    : ((await table(deps, 'wa_messages').distinct('slug').orderBy('slug')) as { slug: string }[]).map(
        r => r.slug
      );
  await transcribeMissing(deps, slugs, summary);
  return summary;
}
