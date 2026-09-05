/**
 * Pure decisions of the media queue: what the file is called, where it goes,
 * and what a failed download means. No filesystem and no network — those
 * belong to the drainer (`drainer.ts`).
 *
 * **Ingest is not download**: the row comes in `pending` and the download runs
 * separately, with bounded concurrency and backoff. Thousands of downloads in a
 * burst from a freshly linked datacenter IP is the most ban-prone thing the
 * design could do.
 */
import { join } from 'node:path';
import type { MediaStatus } from './mapping.ts';
import { jidPhone } from './mapping.ts';
import { CoreError, storedErrorText } from './errors.ts';

/** After this many attempts a retryable media failure becomes permanent: hitting
 *  the CDN for an object that is not coming back only adds suspicious traffic. */
export const MEDIA_MAX_ATTEMPTS = 6;

const RETRY_BASE_MS = 5 * 60 * 1000;
const RETRY_CAP_MS = 6 * 60 * 60 * 1000;

const EXTENSION_BY_MIME: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'text/plain': 'txt'
};

/** `application/pdf; codecs=…` → `pdf`. Without a known mapping it falls back to
 *  the subtype, stripped of anything that is not alphanumeric. */
export function extensionForMime(mime: string | null | undefined): string {
  if (!mime) {
    return 'bin';
  }
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  const known = EXTENSION_BY_MIME[base];
  if (known) {
    return known;
  }
  const subtype = base.split('/')[1]?.replace(/[^a-z0-9]/g, '') ?? '';
  return subtype === '' ? 'bin' : subtype.slice(0, 8);
}

const MAX_FILENAME = 120;

// eslint-disable-next-line no-control-regex -- these are exactly the ones to remove
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/**
 * `fileName` is controlled by the sender: it arrives as is from the other phone.
 * Before it touches the filesystem it loses paths (`../`, `/`), NUL and control
 * characters. `null` means "unusable, derive one from the id".
 */
export function sanitizeFilename(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const base = raw.split(/[/\\]/).pop() ?? '';
  // Leading dots go entirely: that kills `..`, `.` and hidden files along the way.
  const cleaned = base.replace(CONTROL_CHARS, '').replace(/^\.+/, '').trim();
  if (cleaned === '') {
    return null;
  }
  if (cleaned.length <= MAX_FILENAME) {
    return cleaned;
  }
  const dot = cleaned.lastIndexOf('.');
  const ext = dot > 0 && cleaned.length - dot <= 10 ? cleaned.slice(dot) : '';
  return cleaned.slice(0, MAX_FILENAME - ext.length) + ext;
}

/** Fallback names for a message without an id or a filename. */
export interface MediaNames {
  /** Used instead of an empty id. */
  noId: string;
  /** Base name of a file that has none: `<file>.<ext>`. */
  file: string;
}

export const DEFAULT_MEDIA_NAMES: MediaNames = { noId: 'no-id', file: 'file' };

/** An id with no surprises for the filesystem: WhatsApp ids are hex, but the
 *  sender generates them and nothing guarantees it. */
function safeId(id: string, names: MediaNames): string {
  const clean = id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
  return clean === '' ? names.noId : clean;
}

/** One readable folder per chat: the phone when there is one, the sanitized JID otherwise. */
export function chatFolder(chatJid: string): string {
  return jidPhone(chatJid) ?? chatJid.replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * Final file name. The id goes first because two files called `quote.pdf` in
 * the same chat are the norm, not the exception, and the second must not
 * overwrite the first.
 */
export function mediaFileName(
  msg: { id: string; filename: string | null; mime: string | null },
  names: MediaNames = DEFAULT_MEDIA_NAMES
): string {
  const safe = sanitizeFilename(msg.filename);
  return `${safeId(msg.id, names)}-${safe ?? `${names.file}.${extensionForMime(msg.mime)}`}`;
}

/** Path relative to the media root (`mediaDir`). It is stored relative so that
 *  moving the archive elsewhere does not invalidate every row. */
export function mediaRelPath(
  msg: {
    slug: string;
    chat_jid: string;
    id: string;
    filename: string | null;
    mime: string | null;
  },
  names: MediaNames = DEFAULT_MEDIA_NAMES
): string {
  return join(msg.slug, chatFolder(msg.chat_jid), mediaFileName(msg, names));
}

/** What WhatsApp answers when the object is no longer on its CDN, which happens
 *  after a few weeks. Retrying that is throwing requests at a wall. */
const DEFINITIVE_TEXT =
  /\b(404|410)\b|not found|no longer available|failed to decrypt|invalid media key|empty media key/i;

function httpStatusOf(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) {
    return null;
  }
  const candidate = err as { status?: unknown; statusCode?: unknown; output?: { statusCode?: unknown } };
  for (const value of [candidate.status, candidate.statusCode, candidate.output?.statusCode]) {
    if (typeof value === 'number') {
      return value;
    }
  }
  return null;
}

/** The text of an error, to store or log (see `storedErrorText`). */
export function errorText(err: unknown): string {
  return storedErrorText(err);
}

export interface MediaFailure {
  status: Extract<MediaStatus, 'failed_permanent' | 'failed_retryable'>;
  reason: string;
}

/**
 * 404/410 = object purged from the CDN → permanent. Anything else is transient
 * until the attempts run out. The distinction matters: for media older than
 * about a month the real success rate is close to zero, and marking it
 * permanent is what keeps the queue clear for what can still be downloaded.
 */
export function mediaFailure(err: unknown, attempts: number, maxAttempts = MEDIA_MAX_ATTEMPTS): MediaFailure {
  const text = errorText(err);
  const status = httpStatusOf(err);
  if (status === 404 || status === 410 || DEFINITIVE_TEXT.test(text)) {
    return { status: 'failed_permanent', reason: text };
  }
  if (attempts >= maxAttempts) {
    return {
      status: 'failed_permanent',
      reason: new CoreError('media_attempts_exhausted', `${text} (gave up after ${maxAttempts} attempts)`, {
        detail: `${maxAttempts}: ${text}`
      }).stored
    };
  }
  return { status: 'failed_retryable', reason: text };
}

/** Capped exponential backoff: 5 min, 10, 20, 40, 80… up to 6 h. */
export function retryDelayMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(RETRY_BASE_MS * 2 ** exponent, RETRY_CAP_MS);
}
