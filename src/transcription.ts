/**
 * Double transcription of the audio stored in `wa_messages.audio`.
 *
 * Three callers get here: the bot's worker (`transcribeNext`), a manual run
 * (`transcribeJob` after `claimTranscriptionByKey`) and the backfill. All three
 * take **the same lease** before calling a model, so an audio is never
 * transcribed (or paid for) twice at the same time. None of this touches
 * `media_status`, and no model failure propagates: it is recorded in that
 * model's column and logged with id, model and a short message — never the
 * audio, the response body or the key.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { table, type CoreDb } from './db.ts';
import { extensionForMime } from './media.ts';
import type { Notice, Polling } from './config.ts';
import { downloadNow, type MessageKey } from './store.ts';
import type { MessageView, StoredTranscription } from './queries.ts';
import { CoreError, storedErrorText } from './errors.ts';
import {
  PermanentTranscriptionError,
  TranscriberPausedError,
  type Transcriber,
  type Transcribers,
  type Transcript
} from './transcriber.ts';

export type Slot = 'a' | 'b';
/** `skipped`: that model was not due in this claim. `paused`: the model is
 *  paused (e.g. out of credit); not the audio's fault, no attempt counted. */
export type SlotOutcome = 'ok' | 'failed' | 'skipped' | 'paused';
export type JobOutcome = Record<Slot, SlotOutcome>;

export const TRANSCRIPTION_MAX_ATTEMPTS = 5;
const LEASE_MS = 10 * 60 * 1000;
/** While the audio runs, the lease is renewed at this pace: a long audio may
 *  take longer than the lease, but a dead process lets it expire. */
const LEASE_RENEW_MS = LEASE_MS / 3;
const ERROR_MAX = 200;
const SLOTS: readonly Slot[] = ['a', 'b'];

export interface TranscriptionJob {
  key: MessageKey;
  audio: Buffer;
  filename: string;
  models: Slot[];
  /** Attempts each model had when claimed: used to notify only the time they
   *  run out, not every time a manual run fails again. */
  attempts: Record<Slot, number>;
}

export interface TranscriptionDeps extends CoreDb {
  transcribers: Transcribers;
  now: () => Date;
  log?: (message: string) => void;
  /** A notice for a person (no audio text, no provider response). */
  notify?: (notice: Notice) => void;
  /** A model ran out of attempts on this audio. The bot reports them one by
   *  one (they arrive a few at a time); manual runs and the backfill can gather
   *  them into a single summary. */
  onExhausted?: (exhausted: Exhausted) => void;
}

export interface Exhausted {
  slug: string;
  slot: Slot;
  label: string;
  chat: string;
  id: string;
  reason: string;
}

/** The notice for a model that ran out of attempts on an audio. */
export function exhaustedNotice(e: Exhausted): Notice {
  return {
    code: 'transcription_exhausted',
    message: `transcription ${e.slot.toUpperCase()} (${e.label}) gave up: ${e.chat} · ${e.id} · ${e.reason}`,
    details: { account: e.slug, slot: e.slot, label: e.label, chat: e.chat, id: e.id, reason: e.reason }
  };
}

/** A model is due if its text is missing, it has attempts left and its wait is over. */
function dueSql(slot: Slot): string {
  const col = `transcription_${slot}`;
  return `(${col} is null and ${col}_attempts < ${TRANSCRIPTION_MAX_ATTEMPTS}
    and (${col}_next_try_at is null or ${col}_next_try_at <= :now))`;
}

/** The models that can run now: unavailable ones are not claimed and spend no attempts. */
export function availableSlots(transcribers: Transcribers): Slot[] {
  return SLOTS.filter(
    slot => transcribers[slot] !== undefined && transcribers[slot].unavailable === undefined
  );
}

interface ClaimedRow {
  slug: string;
  chat_jid: string;
  id: string;
  from_me: boolean;
  mime: string | null;
  audio: Buffer;
  run_a: boolean;
  run_b: boolean;
  attempts_a: number;
  attempts_b: number;
}

function toJob(row: ClaimedRow): TranscriptionJob {
  return {
    key: { slug: row.slug, chat_jid: row.chat_jid, id: row.id, from_me: row.from_me },
    audio: row.audio,
    filename: `audio.${extensionForMime(row.mime)}`,
    models: SLOTS.filter(slot => (slot === 'a' ? row.run_a : row.run_b)),
    attempts: { a: row.attempts_a, b: row.attempts_b }
  };
}

const CLAIMED_COLUMNS =
  'm.slug, m.chat_jid, m.id, m.from_me, m.mime, m.audio, m.transcription_a_attempts as attempts_a, m.transcription_b_attempts as attempts_b';

/**
 * Claims ONE audio of the account with some model due, newest first.
 * `FOR UPDATE SKIP LOCKED` + a 10-minute lease: a crash does not keep the audio
 * taken forever.
 */
export async function claimNextTranscription(
  ctx: CoreDb,
  slug: string,
  now: Date,
  slots: readonly Slot[] = SLOTS
): Promise<TranscriptionJob | null> {
  if (slots.length === 0) {
    return null;
  }
  const due = (slot: Slot) => (slots.includes(slot) ? dueSql(slot) : 'false');
  const result = await ctx.db.raw(
    `with pick as materialized (
       select slug, chat_jid, id, from_me from :schema:.:messages:
       where slug = :slug and audio is not null
         and (transcription_lease_until is null or transcription_lease_until <= :now)
         and (${slots.map(dueSql).join(' or ')})
       order by ts desc
       limit 1
       for update skip locked
     )
     update :schema:.:messages: m
     set transcription_lease_until = :lease
     from pick
     where m.slug = pick.slug and m.chat_jid = pick.chat_jid
       and m.id = pick.id and m.from_me = pick.from_me
     returning ${CLAIMED_COLUMNS}, ${due('a')} as run_a, ${due('b')} as run_b`,
    { schema: ctx.schema, messages: 'wa_messages', slug, now, lease: new Date(now.getTime() + LEASE_MS) }
  );
  const row = (result as { rows: ClaimedRow[] }).rows[0];
  return row ? toJob(row) : null;
}

/**
 * Manual claim: runs whatever is missing even if the model is waiting or out of
 * attempts — a person asked for it —, or both with `force`. `null` if the audio
 * is not in the database or someone else holds it.
 */
export async function claimTranscriptionByKey(
  ctx: CoreDb,
  key: MessageKey,
  now: Date,
  force: boolean
): Promise<TranscriptionJob | null> {
  const result = await ctx.db.raw(
    `update :schema:.:messages: m
     set transcription_lease_until = :lease
     where m.slug = :slug and m.chat_jid = :chat_jid and m.id = :id and m.from_me = :from_me
       and m.audio is not null
       and (m.transcription_lease_until is null or m.transcription_lease_until <= :now)
     returning ${CLAIMED_COLUMNS},
       (:force or m.transcription_a is null) as run_a, (:force or m.transcription_b is null) as run_b`,
    {
      schema: ctx.schema,
      messages: 'wa_messages',
      ...key,
      now,
      force,
      lease: new Date(now.getTime() + LEASE_MS)
    }
  );
  const row = (result as { rows: ClaimedRow[] }).rows[0];
  return row ? toJob(row) : null;
}

async function saveTranscript(
  ctx: CoreDb,
  key: MessageKey,
  slot: Slot,
  transcript: Transcript,
  force: boolean
): Promise<void> {
  const col = `transcription_${slot}`;
  const q = table(ctx, 'wa_messages')
    .where(key)
    .update({
      [col]: JSON.stringify(transcript),
      [`${col}_next_try_at`]: null,
      [`${col}_error`]: null
    });
  await (force ? q : q.whereNull(col));
}

/** Backoff 2, 4, 8, 16 min (2^attempts); final at the 5th. Only while the
 *  model has no text yet: with `force`, a failure leaves what is stored alone. */
async function recordFailure(
  ctx: CoreDb,
  key: MessageKey,
  slot: Slot,
  now: Date,
  message: string,
  permanent: boolean
): Promise<number> {
  const col = `transcription_${slot}`;
  const { db } = ctx;
  return table(ctx, 'wa_messages')
    .where(key)
    .whereNull(col)
    .update(
      permanent
        ? {
            [`${col}_attempts`]: TRANSCRIPTION_MAX_ATTEMPTS,
            [`${col}_next_try_at`]: null,
            [`${col}_error`]: message
          }
        : {
            [`${col}_attempts`]: db.raw(`${col}_attempts + 1`),
            [`${col}_next_try_at`]: db.raw(
              `?::timestamptz + power(2, ${col}_attempts + 1) * interval '1 minute'`,
              [now]
            ),
            [`${col}_error`]: message
          }
    );
}

async function chatLabel(ctx: CoreDb, key: MessageKey): Promise<string> {
  const chat = (await table(ctx, 'wa_chats')
    .where({ slug: key.slug, jid: key.chat_jid })
    .first('name', 'phone')) as { name: string | null; phone: string | null } | undefined;
  return chat?.name ?? chat?.phone ?? key.chat_jid;
}

/**
 * Never throws: `transcribeJob` releases the lease when both are done, and a
 * model that rejects must not release it while the other is still running.
 *
 * When an audio runs out of attempts for a model (the 5th failure, or a
 * permanent one) it is reported once through `onExhausted`: otherwise that
 * audio would stay untranscribed silently. Empty text is not reported: nobody
 * can act on it.
 */
async function runModel(
  deps: TranscriptionDeps,
  job: TranscriptionJob,
  slot: Slot,
  transcriber: Transcriber,
  force: boolean,
  localModelFree?: Promise<unknown>
): Promise<SlotOutcome> {
  const tag = `transcription ${slot.toUpperCase()} (${transcriber.label}) ${job.key.id}`;
  let failure: Error;
  try {
    const transcript = await transcriber.run(job.audio, job.filename, {
      localModelFree,
      log: message => deps.log?.(`${tag}: ${message}`)
    });
    if (transcript.text.trim() === '') {
      // Audio without speech is always empty: retrying just pays for it again.
      throw new CoreError('empty_transcript', 'empty transcript');
    }
    await saveTranscript(deps, job.key, slot, transcript, force);
    return 'ok';
  } catch (err) {
    failure = err instanceof Error ? err : new Error(String(err));
  }
  const message = storedErrorText(failure).slice(0, ERROR_MAX);
  // Audio without speech: final, but nobody can act on it, so no notice.
  const empty = failure instanceof CoreError && failure.code === 'empty_transcript';
  deps.log?.(`${tag}: ${message}`);
  if (failure instanceof TranscriberPausedError) {
    // Not the audio's fault: no attempt, no columns. The model stays paused in this process.
    if (failure.shouldNotify) {
      deps.notify?.({
        code: 'transcriber_paused',
        message: `transcription ${slot.toUpperCase()} paused: ${message}`,
        details: { account: job.key.slug, slot, reason: message }
      });
    }
    return 'paused';
  }
  try {
    const permanent = empty || failure instanceof PermanentTranscriptionError;
    const written = await recordFailure(deps, job.key, slot, deps.now(), message, permanent);
    const attempts = permanent ? TRANSCRIPTION_MAX_ATTEMPTS : job.attempts[slot] + 1;
    const exhausted =
      written > 0 &&
      job.attempts[slot] < TRANSCRIPTION_MAX_ATTEMPTS &&
      attempts >= TRANSCRIPTION_MAX_ATTEMPTS &&
      !empty;
    if (exhausted) {
      deps.onExhausted?.({
        slug: job.key.slug,
        slot,
        label: transcriber.label,
        chat: await chatLabel(deps, job.key),
        id: job.key.id,
        reason: message
      });
    }
  } catch (err) {
    deps.log?.(
      `${tag}: could not record the failure: ${err instanceof Error ? err.message.slice(0, ERROR_MAX) : 'error'}`
    );
  }
  return 'failed';
}

/**
 * Extends the lease every `LEASE_RENEW_MS` until the returned function is
 * called. Only renews a lease that is still valid: it does not revive an
 * expired or released one. Limitation: the lease has no owner token, so it
 * cannot tell ours from one someone else claimed after ours expired; if that
 * other lease is still valid, it extends it too. That only happens if this
 * process stalls for more than 10 minutes in a row (the interval is ~3 min).
 * Never throws.
 */
function renewLease(deps: TranscriptionDeps, job: TranscriptionJob): () => void {
  const timer = setInterval(() => {
    const now = deps.now();
    table(deps, 'wa_messages')
      .where(job.key)
      .where('transcription_lease_until', '>', now)
      .update({ transcription_lease_until: new Date(now.getTime() + LEASE_MS) })
      .catch((err: unknown) =>
        deps.log?.(
          `transcription ${job.key.id}: could not renew the lease: ${err instanceof Error ? err.message.slice(0, ERROR_MAX) : 'error'}`
        )
      );
  }, LEASE_RENEW_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/** Runs the claimed models and releases the lease no matter what. */
export async function transcribeJob(
  deps: TranscriptionDeps,
  job: TranscriptionJob,
  force = false
): Promise<JobOutcome> {
  const stopRenewing = renewLease(deps, job);
  try {
    const skipped = Promise.resolve('skipped' as const);
    // runModel never throws, so `a` always settles: B waits for it to recover
    // gaps with the local model without queueing behind A.
    const { a: modelA, b: modelB } = deps.transcribers;
    const a = job.models.includes('a') && modelA ? runModel(deps, job, 'a', modelA, force) : skipped;
    const b = job.models.includes('b') && modelB ? runModel(deps, job, 'b', modelB, force, a) : skipped;
    const [resultA, resultB] = await Promise.all([a, b]);
    return { a: resultA, b: resultB };
  } finally {
    stopRenewing();
    await table(deps, 'wa_messages').where(job.key).update({ transcription_lease_until: null });
  }
}

/** One worker step: `null` when there is nothing left to do. */
export async function transcribeNext(deps: TranscriptionDeps, slug: string): Promise<JobOutcome | null> {
  const job = await claimNextTranscription(deps, slug, deps.now(), availableSlots(deps.transcribers));
  return job ? transcribeJob(deps, job) : null;
}

export type DiskLoad = 'loaded' | 'missing' | 'sha_mismatch';

/**
 * Copies the file from disk into `audio` (only if still empty) and checks the
 * database sha256 against the file's: a badly copied audio cannot pass as a
 * good one. On mismatch it is emptied again and reported.
 */
export async function loadAudioFromDisk(ctx: CoreDb, key: MessageKey, absPath: string): Promise<DiskLoad> {
  let data: Buffer;
  try {
    data = await readFile(absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 'missing';
    }
    throw err;
  }
  const wrote = await table(ctx, 'wa_messages').where(key).whereNull('audio').update({ audio: data });
  const stored = (await ctx.db.raw(
    `select encode(sha256(audio), 'hex') as sha from ??.??
     where slug = ? and chat_jid = ? and id = ? and from_me = ?`,
    [ctx.schema, 'wa_messages', key.slug, key.chat_jid, key.id, key.from_me]
  )) as { rows: { sha: string | null }[] };
  if (stored.rows[0]?.sha === createHash('sha256').update(data).digest('hex')) {
    return 'loaded';
  }
  if (wrote > 0) {
    await table(ctx, 'wa_messages').where(key).update({ audio: null });
  }
  return 'sha_mismatch';
}

/**
 * Makes sure the audio is in the database before transcribing: if it already
 * is, the file is neither read nor hashed again; otherwise it is loaded from
 * `absPath`. Throws `audio_missing` (neither in the database nor on disk) or
 * `audio_sha_mismatch` (bad copy; not loaded).
 */
export async function ensureAudioInDb(ctx: CoreDb, key: MessageKey, absPath: string): Promise<void> {
  if ((await table(ctx, 'wa_messages').where(key).whereNotNull('audio').first('id')) !== undefined) {
    return;
  }
  const load = await loadAudioFromDisk(ctx, key, absPath);
  if (load === 'missing') {
    throw new CoreError('audio_missing', `audio ${key.id} is neither in the database nor on disk`, {
      id: key.id,
      path: absPath
    });
  }
  if (load === 'sha_mismatch') {
    throw new CoreError('audio_sha_mismatch', `audio ${key.id} was copied badly from disk (sha256 differs)`, {
      id: key.id
    });
  }
}

/** Why one of `slots` cannot run now (its transcriber says it is unavailable);
 *  `undefined` if all of them can, or have no transcriber at all. */
export function unavailableReason(transcribers: Transcribers, slots: readonly Slot[]): string | undefined {
  return slots.map(slot => transcribers[slot]?.unavailable).find(reason => reason !== undefined);
}

export interface StoredTranscriptions {
  transcription_a: StoredTranscription | null;
  transcription_b: StoredTranscription | null;
  transcription_a_error: string | null;
  transcription_b_error: string | null;
}

/** Both transcriptions of an audio and their last errors, as stored. */
export async function storedTranscriptions(ctx: CoreDb, key: MessageKey): Promise<StoredTranscriptions> {
  return (await table(ctx, 'wa_messages')
    .where(key)
    .first(
      'transcription_a',
      'transcription_b',
      'transcription_a_error',
      'transcription_b_error'
    )) as StoredTranscriptions;
}

export interface OnDemandDeps extends TranscriptionDeps {
  /** Root of the media on disk: `media_path` is relative to it. */
  mediaDir: string;
  /** Waiting for the bot to download an audio that is not on disk yet. */
  polling: Polling;
}

export type OnDemandResult =
  /** A transcriber that is needed cannot run: nothing was claimed or written. */
  | { kind: 'unavailable'; audio: MessageView; reason: string }
  /** Someone else (the bot's worker, another run) holds the audio's lease. */
  | { kind: 'busy'; audio: MessageView }
  | {
      kind: 'done';
      audio: MessageView;
      /** Absolute path of the audio file. */
      path: string;
      outcome: JobOutcome;
      stored: StoredTranscriptions;
    };

/**
 * A transcription asked for by a person: waits for the audio if it is not
 * downloaded yet (requeueing it if it had failed), makes sure it is in the
 * database and runs whatever is missing (both with `force`) under the same
 * lease as the worker. A needed transcriber that is unavailable stops it
 * before claiming: a configuration problem spends no attempts.
 */
export async function transcribeOnDemand(
  deps: OnDemandDeps,
  slug: string,
  target: MessageView,
  force: boolean
): Promise<OnDemandResult> {
  const audio =
    target.media_status === 'downloaded'
      ? target
      : await downloadNow(
          deps,
          { slug, chat_jid: target.chat_jid, id: target.id, from_me: target.from_me },
          deps.polling
        );
  const key: MessageKey = { slug, chat_jid: audio.chat_jid, id: audio.id, from_me: audio.from_me };
  const path = join(deps.mediaDir, audio.media_path ?? '');
  const before = await storedTranscriptions(deps, key);
  const needed = SLOTS.filter(slot => force || before[`transcription_${slot}`] === null);
  const reason = unavailableReason(deps.transcribers, needed);
  if (reason !== undefined) {
    return { kind: 'unavailable', audio, reason };
  }
  await ensureAudioInDb(deps, key, path);
  const job = await claimTranscriptionByKey(deps, key, deps.now(), force);
  if (!job) {
    return { kind: 'busy', audio };
  }
  const outcome = await transcribeJob(deps, job, force);
  return { kind: 'done', audio, path, outcome, stored: await storedTranscriptions(deps, key) };
}
