/**
 * A `Transcriber` for any server that speaks the de facto standard
 * transcription endpoint: `POST {url}/v1/audio/transcriptions`, multipart with
 * `file`, `model` and optionally `language`, answering JSON with `text`. That
 * covers local Whisper servers as well as hosted ones.
 *
 * The API key, when given, travels only in the `Authorization` header: it is
 * never logged and never part of an error message. Error messages are stored
 * in the database and logged, so they never carry the URL either: a URL with
 * `user:password` is refused, and the query string (where some servers take a
 * key) is redacted from an echoed answer.
 */
import type { Transcriber, Transcript } from './transcriber.ts';

export interface WhisperHttpOptions {
  /** Base URL of the server, without the `/v1/...` path: http or https, without `user:password`. */
  url: string;
  /** Sent as `model` and stored as the transcript's model id. Default `whisper-1`. */
  model?: string;
  /** Sent as `Authorization: Bearer <apiKey>`. */
  apiKey?: string;
  /** ISO-639-1 hint (`en`, `es`). Without it the server detects the language. */
  language?: string;
  /** For the logs. Default `whisper-http`. */
  label?: string;
  /** Per request. Default 120 s. */
  timeoutMs?: number;
}

/** A non-2xx answer from the transcription server. */
export class WhisperHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'WhisperHttpError';
    this.status = status;
  }
}

const DEFAULT_MODEL = 'whisper-1';
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_BODY_IN_ERROR = 200;

/** Query values shorter than this (a version, a language) are not secrets, and
 *  redacting them would garble the rest of the text. */
const MIN_SECRET_LENGTH = 8;

/** Checked once, when the transcriber is built; the messages never repeat the URL. */
function endpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError('whisperHttpTranscriber: url is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError('whisperHttpTranscriber: url must be http or https');
  }
  if (url.username !== '' || url.password !== '') {
    throw new TypeError('whisperHttpTranscriber: url must not contain user:password (use apiKey)');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/audio/transcriptions`;
  return url;
}

/** What a server that echoes the request back must not put in our error. */
function secretsOf(target: URL, apiKey: string | undefined): string[] {
  const query = target.search.slice(1);
  const values = [...target.searchParams.values()].filter(v => v.length >= MIN_SECRET_LENGTH);
  return [apiKey, query, ...values].filter((v): v is string => v !== undefined && v !== '');
}

function redact(text: string, secrets: readonly string[]): string {
  return secrets.reduce((out, secret) => out.split(secret).join('[redacted]'), text);
}

export function whisperHttpTranscriber(options: WhisperHttpOptions): Transcriber {
  const model = options.model ?? DEFAULT_MODEL;
  const target = endpoint(options.url);
  const secrets = secretsOf(target, options.apiKey);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers: Record<string, string> = options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {};

  return {
    label: options.label ?? 'whisper-http',
    async run(audio: Buffer, filename: string): Promise<Transcript> {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(audio)]), filename);
      form.append('model', model);
      if (options.language) {
        form.append('language', options.language);
      }
      const response = await fetch(target, {
        method: 'POST',
        headers,
        body: form,
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!response.ok) {
        const body = redact(await response.text(), secrets).slice(0, MAX_BODY_IN_ERROR);
        throw new WhisperHttpError(
          response.status,
          `transcription server answered HTTP ${response.status}${body ? `: ${body}` : ''}`
        );
      }
      const payload = (await response.json()) as { text?: unknown; language?: unknown };
      if (typeof payload.text !== 'string') {
        throw new Error('transcription server answered without a "text" string');
      }
      return {
        model,
        text: payload.text.trim(),
        language: typeof payload.language === 'string' ? payload.language : (options.language ?? null)
      };
    }
  };
}
