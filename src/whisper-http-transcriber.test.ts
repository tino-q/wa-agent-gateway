import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WhisperHttpError, whisperHttpTranscriber } from './whisper-http-transcriber.ts';

interface Received {
  method: string | undefined;
  path: string | undefined;
  authorization: string | undefined;
  form: FormData;
}

let server: Server | undefined;

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise(resolve => server?.close(resolve) ?? resolve(undefined));
  server = undefined;
});

/** A local server; `respond` decides the answer. Returns its base URL and what it received. */
async function serve(
  respond: (req: IncomingMessage, res: ServerResponse) => void
): Promise<{ url: string; received: Received[] }> {
  const received: Received[] = [];
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      void new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] ?? '' } })
        .formData()
        .then(form => {
          received.push({ method: req.method, path: req.url, authorization: req.headers.authorization, form });
          respond(req, res);
        });
    });
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/`, received };
}

const json = (status: number, body: unknown) => (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

describe('whisperHttpTranscriber', () => {
  it('posts the audio as multipart to /v1/audio/transcriptions and returns the text', async () => {
    const { url, received } = await serve(json(200, { text: ' the garden opens at nine \n' }));
    const transcriber = whisperHttpTranscriber({ url, model: 'small', language: 'en', label: 'local' });

    const transcript = await transcriber.run(Buffer.from('fake audio bytes'), 'note.ogg');

    expect(transcriber.label).toBe('local');
    expect(transcript).toEqual({ model: 'small', text: 'the garden opens at nine', language: 'en' });
    const [request] = received;
    expect(request?.method).toBe('POST');
    expect(request?.path).toBe('/v1/audio/transcriptions');
    expect(request?.authorization).toBeUndefined();
    expect(request?.form.get('model')).toBe('small');
    expect(request?.form.get('language')).toBe('en');
    const file = request?.form.get('file') as File;
    expect(file.name).toBe('note.ogg');
    expect(Buffer.from(await file.arrayBuffer()).toString()).toBe('fake audio bytes');
  });

  it('sends the API key as a bearer token', async () => {
    const { url, received } = await serve(json(200, { text: 'hi', language: 'english' }));

    const transcript = await whisperHttpTranscriber({ url, apiKey: 'test-key-123' }).run(Buffer.from('x'), 'a.ogg');

    expect(received[0]?.authorization).toBe('Bearer test-key-123');
    expect(received[0]?.form.has('language')).toBe(false);
    expect(transcript).toEqual({ model: 'whisper-1', text: 'hi', language: 'english' });
  });

  it('turns an HTTP error into an error with the status, without the API key', async () => {
    const { url } = await serve((req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`model crashed; you sent ${req.headers.authorization}`);
    });

    const error = await whisperHttpTranscriber({ url, apiKey: 'test-key-123' })
      .run(Buffer.from('x'), 'a.ogg')
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(WhisperHttpError);
    expect((error as WhisperHttpError).status).toBe(500);
    expect((error as Error).message).toMatch(/HTTP 500/);
    expect((error as Error).message).not.toContain('test-key-123');
  });

  it.each([400, 503])('treats HTTP %i as a failure even when the body carries a "text"', async status => {
    const { url } = await serve(json(status, { text: 'this is not a transcript' }));

    const error = await whisperHttpTranscriber({ url })
      .run(Buffer.from('x'), 'a.ogg')
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(WhisperHttpError);
    expect((error as WhisperHttpError).status).toBe(status);
  });

  it('keeps the query string, and redacts it from an echoed error', async () => {
    const { url, received } = await serve((req, res) => {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end(`bad key in ${req.url}`);
    });

    const error = await whisperHttpTranscriber({ url: `${url}?api_key=query-secret-123` })
      .run(Buffer.from('x'), 'a.ogg')
      .catch((err: unknown) => err);

    expect(received[0]?.path).toBe('/v1/audio/transcriptions?api_key=query-secret-123');
    expect((error as Error).message).toMatch(/HTTP 401: bad key in \/v1\/audio\/transcriptions\?\[redacted\]/);
    expect((error as Error).message).not.toContain('query-secret-123');
  });

  it.each([
    ['http://user:url-secret-1@127.0.0.1:1/', /must not contain user:password/],
    ['ftp://127.0.0.1/url-secret-1', /must be http or https/],
    ['localhost:url-secret-1', /must be http or https/],
    ['http://[url-secret-1', /not a valid URL/]
  ])('refuses the URL %s when built, without repeating it', (url, message) => {
    expect(() => whisperHttpTranscriber({ url })).toThrow(message);
    expect(() => whisperHttpTranscriber({ url })).not.toThrow(/url-secret-1/);
  });

  it('gives up after the timeout', async () => {
    const { url } = await serve(() => {
      // Never answers.
    });

    const error = await whisperHttpTranscriber({ url, timeoutMs: 200 })
      .run(Buffer.from('x'), 'a.ogg')
      .catch((err: unknown) => err);

    expect((error as Error).name).toBe('TimeoutError');
  });
});
