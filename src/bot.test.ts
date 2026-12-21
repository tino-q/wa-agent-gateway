/**
 * The `createBot` contract a host cannot see: `stop()` leaves none of the bot's
 * timers alive (nor the connection retry), does not close the database, and a
 * stopped bot does not start again.
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import knex, { type Knex } from 'knex';
import type { WASocket } from 'baileys';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBot, type BotSeams } from './bot.ts';
import type { CoreConfig } from './config.ts';
import { failing, fakeTranscribers } from './fake-transcribers.ts';
import { coreDb } from './db.ts';
import { generatedSearchConfig } from './queries.ts';
import { testDbConnection } from './test-db.ts';
import { transcribeNext } from './transcription.ts';
import { markInterruptedSendsUncertain } from './outbox.ts';

// The real one, watched: a test can tell when a transcription round is over.
vi.mock('./transcription.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('./transcription.ts')>();
  return { ...actual, transcribeNext: vi.fn(actual.transcribeNext) };
});

// The real one, watched: a test makes the startup step fail.
vi.mock('./outbox.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('./outbox.ts')>();
  return { ...actual, markInterruptedSendsUncertain: vi.fn(actual.markInterruptedSendsUncertain) };
});

const SLUG = 'acc1';
let db: Knex;
let dir: string;
/** The configuration the shared test tables' search column was built with. */
let columnSearch: string;
/** A configuration the column was not built with. */
let otherSearch: string;

beforeAll(async () => {
  db = knex({
    client: 'pg',
    connection: testDbConnection(),
    pool: { min: 1, max: 5 }
  });
  columnSearch = (await generatedSearchConfig(coreDb(db, 'public'))).generated!;
  otherSearch = columnSearch === 'simple' ? 'english' : 'simple';
});

afterAll(async () => {
  await db.destroy();
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wa-create-bot-'));
  await db('wa_events').where({ slug: SLUG }).del();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** Where `bot.ts` is, wherever this folder lives: stack frames name it by its absolute path. */
const BOT_SOURCE = fileURLToPath(new URL('./bot.ts', import.meta.url));

/** Timers created from `bot.ts` that have neither fired nor been cancelled. */
function trackBotTimers(): () => number {
  const pending = new Set<unknown>();
  const fromBot = () =>
    (new Error().stack ?? '')
      .split('\n')
      .slice(2)
      .find(frame => !frame.includes('bot.test.ts') && !frame.includes('node_modules'))
      ?.includes(BOT_SOURCE) ?? false;
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  const realClearTimeout = globalThis.clearTimeout;
  const realClearInterval = globalThis.clearInterval;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    const mine = fromBot();
    const handle = realSetTimeout(() => {
      pending.delete(handle);
      fn();
    }, ms);
    if (mine) {
      pending.add(handle);
    }
    return handle;
  }) as typeof setTimeout);
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
    const handle = realSetInterval(fn, ms);
    if (fromBot()) {
      pending.add(handle);
    }
    return handle;
  }) as typeof setInterval);
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation((handle => {
    pending.delete(handle);
    realClearTimeout(handle);
  }) as typeof clearTimeout);
  vi.spyOn(globalThis, 'clearInterval').mockImplementation((handle => {
    pending.delete(handle);
    realClearInterval(handle);
  }) as typeof clearInterval);
  return () => pending.size;
}

interface FakeSeams {
  seams: Partial<BotSeams>;
  sockets: { emit: EventEmitter; ended: boolean }[];
  /** Arguments of each `authRegistered` and `createSocket` call, in order. */
  authChecks: string[];
  socketCalls: { authDir: string; options: unknown }[];
}

function fakeSeams(): FakeSeams {
  const sockets: FakeSeams['sockets'] = [];
  const authChecks: string[] = [];
  const socketCalls: FakeSeams['socketCalls'] = [];
  return {
    sockets,
    authChecks,
    socketCalls,
    seams: {
      authRegistered: dir => {
        authChecks.push(dir);
        return Promise.resolve(true);
      },
      createSocket: (dir, _logger, options) => {
        socketCalls.push({ authDir: dir, options });
        const ev = new EventEmitter();
        const entry = { emit: ev, ended: false };
        sockets.push(entry);
        const sock = {
          ev: { on: (event: string, fn: (payload: unknown) => void) => ev.on(event, fn) },
          end: () => {
            entry.ended = true;
            return Promise.resolve();
          }
        } as unknown as WASocket;
        return Promise.resolve({ sock, saveCreds: () => Promise.resolve(), registered: true });
      }
    }
  };
}

function bot(seams: Partial<BotSeams>, extra: Partial<CoreConfig> = {}) {
  return createBot(
    {
      db,
      schema: 'public',
      account: SLUG,
      authDir: join(dir, 'auth'),
      mediaDir: join(dir, 'media'),
      notifier: () => {},
      transcribers: () => fakeTranscribers().transcribers,
      search: { config: columnSearch },
      ...extra
    },
    seams
  );
}

describe('createBot', () => {
  it('stop() cancels the intervals and the pending reconnection, and closes the socket', async () => {
    const pendingTimers = trackBotTimers();
    const { seams, sockets } = fakeSeams();
    const running = bot(seams);
    await running.start();
    expect(pendingTimers()).toBe(4);

    sockets[0]!.emit.emit('connection.update', { connection: 'open' });
    sockets[0]!.emit.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 428 } } }
    });
    expect(pendingTimers()).toBe(5);

    await running.stop();
    expect(pendingTimers()).toBe(0);
    expect(sockets).toHaveLength(1);
    // The bot writes its connection events without waiting for them: let both
    // land here, or they fall into the next test after its clean-up.
    await vi.waitFor(async () => {
      const written = await db('wa_events')
        .where({ slug: SLUG })
        .whereIn('type', ['connected', 'disconnected']);
      expect(written).toHaveLength(2);
    });
  });

  it('starts with the search configuration of the column; with another it rejects with no intervals or socket', async () => {
    const pendingTimers = trackBotTimers();
    const wrong = fakeSeams();
    await expect(bot(wrong.seams, { search: { config: otherSearch } }).start()).rejects.toThrow(
      `configured with '${otherSearch}' but public.wa_messages.search is built with '${columnSearch}'`
    );
    expect(pendingTimers()).toBe(0);
    expect(wrong.authChecks).toEqual([]);
    expect(wrong.socketCalls).toEqual([]);
    expect(await db('wa_events').where({ slug: SLUG })).toHaveLength(0);

    const right = fakeSeams();
    const running = bot(right.seams);
    await running.start();
    await running.stop();
    expect(right.socketCalls).toHaveLength(1);
  });

  it('if marking the interrupted sends fails, start() rejects with no intervals or socket', async () => {
    const pendingTimers = trackBotTimers();
    vi.mocked(markInterruptedSendsUncertain).mockRejectedValueOnce(new Error('database unavailable'));
    const fake = fakeSeams();
    await expect(bot(fake.seams).start()).rejects.toThrow('database unavailable');
    expect(pendingTimers()).toBe(0);
    expect(fake.socketCalls).toEqual([]);
  });

  it('stop() does not close the database: a later query works', async () => {
    const running = bot(fakeSeams().seams);
    await running.start();
    await running.stop();
    expect(await db('wa_events').where({ slug: SLUG, type: 'heartbeat' })).toHaveLength(1);
  });

  it('a second start(), also after stop(), rejects without opening another socket', async () => {
    const { seams, sockets } = fakeSeams();
    const running = bot(seams);
    await running.start();
    await expect(running.start()).rejects.toThrow('already started');
    await running.stop();
    await expect(running.start()).rejects.toThrow('already started');
    expect(sockets).toHaveLength(1);
  });

  it('opens the session in the configured directory and, without history, does not ask for the full history', async () => {
    const fake = fakeSeams();
    const running = bot(fake.seams);
    await running.start();
    await running.stop();
    expect(fake.authChecks).toEqual([join(dir, 'auth')]);
    expect(fake.socketCalls).toEqual([
      { authDir: join(dir, 'auth'), options: expect.objectContaining({ syncFullHistory: false }) }
    ]);
  });

  it('with history.syncFull it asks for the full history', async () => {
    const fake = fakeSeams();
    const running = bot(fake.seams, { history: { syncFull: true } });
    await running.start();
    await running.stop();
    expect(fake.socketCalls).toEqual([
      { authDir: join(dir, 'auth'), options: expect.objectContaining({ syncFullHistory: true }) }
    ]);
  });

  it('if WhatsApp unlinks it, it warns through the configured notifier', async () => {
    const notifier = vi.fn();
    const { seams, sockets } = fakeSeams();
    const running = bot(seams, { notifier });
    await running.start();
    sockets[0]!.emit.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 401 } } }
    });
    await running.stop();
    expect(notifier).toHaveBeenCalledWith(expect.objectContaining({ code: 'logged_out' }));
  });

  it('a history sync is recorded with its counters, and without a type it is unknown', async () => {
    const { seams, sockets } = fakeSeams();
    const running = bot(seams);
    await running.start();
    sockets[0]!.emit.emit('messaging-history.set', { chats: [], messages: [], syncType: null });
    const metadata = await vi.waitFor(async () => {
      const row = await db('wa_events').where({ slug: SLUG, type: 'history_sync' }).first('metadata');
      expect(row).toBeDefined();
      return (row as { metadata: unknown }).metadata;
    });
    await running.stop();
    expect(metadata).toEqual({
      syncType: 'unknown',
      chats: 0,
      received: 0,
      inserted: 0,
      duplicate: 0,
      edit: 0,
      revoke: 0,
      unknown: 0,
      skipped: 0,
      error: 0
    });
  });

  it('every dispatcher round calls the configured beforeDispatch with a transaction', async () => {
    const calls: { isTransaction: boolean | undefined; slug: string }[] = [];
    const { seams, sockets } = fakeSeams();
    const running = bot(seams, {
      beforeDispatch: (trx, slug) => {
        calls.push({ isTransaction: trx.isTransaction, slug });
        return Promise.resolve();
      }
    });
    await running.start();
    sockets[0]!.emit.emit('connection.update', { connection: 'open' });
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0), { timeout: 3_000 });
    await running.stop();
    expect(calls[0]).toEqual({ isTransaction: true, slug: SLUG });
  });

  it('at startup a send left sending becomes uncertain before any dispatch; the pending one behind it goes out later', async () => {
    const CHAT = '15550100001@s.whatsapp.net';
    const now = Date.now();
    const row = (requestId: string, state: string, at: Date) => ({
      slug: SLUG,
      request_id: requestId,
      chat_jid: CHAT,
      body: requestId,
      message_id: `MSG-${requestId}`,
      state,
      created_at: at,
      not_before: at,
      expires_at: new Date(at.getTime() + 60_000),
      started_at: state === 'pending' ? null : at,
      sent_at: state === 'sent' ? at : null
    });
    const lastSent = new Date(now - 18_000);
    await db('wa_outbox').where({ slug: SLUG }).del();
    await db('wa_outbox').insert([
      row('earlier-sent-1', 'sent', lastSent),
      // Older than the in-flight hold, so only the startup step can explain its new state.
      row('interrupted-1', 'sending', new Date(now - 50_000)),
      row('waiting-behind-1', 'pending', new Date(now))
    ]);
    const firstRound: (string | undefined)[] = [];
    const sent: string[] = [];
    const { seams, sockets } = fakeSeams();
    const createSocket = seams.createSocket!;
    seams.createSocket = async (...args) => {
      const bundle = await createSocket(...args);
      Object.assign(bundle.sock, {
        sendPresenceUpdate: () => Promise.resolve(),
        sendMessage: (jid: string, _content: unknown, options: { messageId: string }) => {
          sent.push(options.messageId);
          return Promise.resolve({
            key: { remoteJid: jid, id: options.messageId, fromMe: true },
            message: { conversation: 'x' },
            messageTimestamp: Math.floor(Date.now() / 1000)
          });
        }
      });
      return bundle;
    };
    const running = bot(seams, {
      beforeDispatch: async trx => {
        if (firstRound.length === 0) {
          const interrupted = await trx('wa_outbox')
            .where({ slug: SLUG, request_id: 'interrupted-1' })
            .first();
          firstRound.push(interrupted?.state);
        }
      }
    });
    try {
      await running.start();
      sockets[0]!.emit.emit('connection.update', { connection: 'open' });
      await vi.waitFor(
        async () =>
          expect(
            await db('wa_outbox').where({ slug: SLUG, request_id: 'waiting-behind-1' }).first()
          ).toMatchObject({
            state: 'sent'
          }),
        { timeout: 10_000, interval: 200 }
      );
    } finally {
      await running.stop();
    }
    expect(firstRound).toEqual(['uncertain']);
    expect(sent).toEqual(['MSG-waiting-behind-1']);
    const rows = await db('wa_outbox').where({ slug: SLUG }).orderBy('request_id');
    expect(rows.find(r => r.request_id === 'interrupted-1')).toMatchObject({
      state: 'uncertain',
      error: 'interrupted'
    });
    const behind = rows.find(r => r.request_id === 'waiting-behind-1');
    expect(new Date(behind.started_at).getTime() - lastSent.getTime()).toBeGreaterThanOrEqual(20_000);
    await db('wa_outbox').where({ slug: SLUG }).del();
  }, 15_000);

  it('a send cut short seconds before the restart still holds the next one 35 s from its start', async () => {
    const CHAT = '15550100001@s.whatsapp.net';
    const now = Date.now();
    // Started 33 s ago: without the hold, the pending one would go out right away.
    const interruptedAt = new Date(now - 33_000);
    const row = (requestId: string, state: string, at: Date) => ({
      slug: SLUG,
      request_id: requestId,
      chat_jid: CHAT,
      body: requestId,
      message_id: `MSG-${requestId}`,
      state,
      created_at: at,
      not_before: at,
      expires_at: new Date(at.getTime() + 60_000),
      started_at: state === 'pending' ? null : at
    });
    await db('wa_outbox').where({ slug: SLUG }).del();
    await db('wa_outbox').insert([
      row('interrupted-2', 'sending', interruptedAt),
      row('waiting-behind-2', 'pending', new Date(now))
    ]);
    const { seams, sockets } = fakeSeams();
    const createSocket = seams.createSocket!;
    seams.createSocket = async (...args) => {
      const bundle = await createSocket(...args);
      Object.assign(bundle.sock, {
        sendPresenceUpdate: () => Promise.resolve(),
        sendMessage: (jid: string, _content: unknown, options: { messageId: string }) =>
          Promise.resolve({
            key: { remoteJid: jid, id: options.messageId, fromMe: true },
            message: { conversation: 'x' },
            messageTimestamp: Math.floor(Date.now() / 1000)
          })
      });
      return bundle;
    };
    const running = bot(seams);
    try {
      await running.start();
      sockets[0]!.emit.emit('connection.update', { connection: 'open' });
      await vi.waitFor(
        async () =>
          expect(
            await db('wa_outbox').where({ slug: SLUG, request_id: 'waiting-behind-2' }).first()
          ).toMatchObject({ state: 'sent' }),
        { timeout: 10_000, interval: 200 }
      );
    } finally {
      await running.stop();
    }
    const rows = await db('wa_outbox').where({ slug: SLUG });
    expect(rows.find(r => r.request_id === 'interrupted-2')).toMatchObject({
      state: 'uncertain',
      error: 'interrupted'
    });
    const behind = rows.find(r => r.request_id === 'waiting-behind-2');
    expect(new Date(behind.started_at).getTime() - interruptedAt.getTime()).toBeGreaterThanOrEqual(35_000);
    await db('wa_outbox').where({ slug: SLUG }).del();
  }, 15_000);

  it('stop() while the connection is opening closes the late socket and does not wire it', async () => {
    const fake = fakeSeams();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const createSocket = fake.seams.createSocket!;
    const running = bot({
      ...fake.seams,
      createSocket: async (...args) => {
        await gate;
        return createSocket(...args);
      }
    });
    const starting = running.start();
    await vi.waitFor(() => expect(fake.authChecks).toHaveLength(1));
    const stopping = running.stop();
    release();
    await Promise.all([starting, stopping]);
    expect(fake.sockets).toHaveLength(1);
    expect(fake.sockets[0]!.ended).toBe(true);
    expect(fake.sockets[0]!.emit.eventNames()).toEqual([]);
  });

  it('start() after a stop() of a bot never started rejects and leaves no intervals', async () => {
    const pendingTimers = trackBotTimers();
    const { seams, sockets } = fakeSeams();
    const running = bot(seams);
    await running.stop();
    await expect(running.start()).rejects.toThrow('was stopped');
    expect(pendingTimers()).toBe(0);
    expect(sockets).toHaveLength(0);
  });

  it('without transcribers the transcription round neither fails nor warns, and the audio stays untranscribed', async () => {
    const rounds = captureTranscribeRound();
    await seedAudio();
    const notices: unknown[] = [];
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { seams } = fakeSeams();
    const running = bot(seams, { transcribers: undefined, notifier: n => notices.push(n) });
    await running.start();
    await rounds.run();
    await running.stop();
    expect(notices).toEqual([]);
    expect(logs.mock.calls.flat().join('\n')).not.toMatch(/transcri/i);
    expect(await audioRow()).toMatchObject({
      transcription_a: null,
      transcription_a_attempts: 0,
      transcription_b: null,
      transcription_b_attempts: 0
    });
  });

  it('a failed transcription is logged once, on the configured log, marked as the worker and without a program name', async () => {
    const rounds = captureTranscribeRound();
    await seedAudio();
    const lines: [string, string | undefined][] = [];
    const { seams } = fakeSeams();
    const { a } = fakeTranscribers({ a: failing('boom') }).transcribers;
    const running = bot(seams, {
      transcribers: () => ({ a }),
      log: (message, source) => lines.push([message, source])
    });
    await running.start();
    await rounds.run();
    await vi.waitFor(async () => expect((await audioRow()).transcription_lease_until).toBeNull());
    await running.stop();
    expect(lines.filter(([message]) => /transcri/.test(message))).toEqual([
      ['transcription A (a) AUDIO-1: boom', 'transcription']
    ]);
  });

  it('without a configured log the lines go to the console with the account, not a program name', async () => {
    const rounds = captureTranscribeRound();
    await seedAudio();
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { seams } = fakeSeams();
    const { a } = fakeTranscribers({ a: failing('boom') }).transcribers;
    const running = bot(seams, { transcribers: () => ({ a }) });
    await running.start();
    await rounds.run();
    await vi.waitFor(async () => expect((await audioRow()).transcription_lease_until).toBeNull());
    await running.stop();
    expect(logs.mock.calls.map(call => call[0]).filter(line => /transcri/.test(String(line)))).toEqual([
      '[acc1] transcription A (a) AUDIO-1: boom'
    ]);
  });

  it('a failed media download is logged on the configured log, marked as the media queue', async () => {
    const realSetInterval = globalThis.setInterval;
    let drainRound: (() => void) | undefined;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === 60_000) {
        drainRound = fn;
      }
      return realSetInterval(fn, ms);
    }) as typeof setInterval);
    await db('wa_messages').where({ slug: SLUG }).del();
    await db('wa_messages').insert({
      slug: SLUG,
      chat_jid: '15550100001@s.whatsapp.net',
      id: 'DOC-1',
      from_me: false,
      ts: new Date(),
      type: 'document',
      mime: 'application/pdf',
      media_status: 'pending',
      raw: JSON.stringify({})
    });
    const lines: [string, string | undefined][] = [];
    const { seams } = fakeSeams();
    const running = bot(
      { ...seams, downloadMedia: () => Promise.reject(new Error('cdn gone')) },
      { log: (message, source) => lines.push([message, source]) }
    );
    await running.start();
    drainRound!();
    await vi.waitFor(() => expect(lines.some(([message]) => message.startsWith('media DOC-1:'))).toBe(true));
    await running.stop();
    expect(lines.filter(([message]) => message.startsWith('media DOC-1:'))).toEqual([
      [expect.stringContaining('cdn gone'), 'media']
    ]);
  });

  it('with only one transcriber the other slot stays empty, with no attempts and no warning', async () => {
    const rounds = captureTranscribeRound();
    await seedAudio();
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { seams } = fakeSeams();
    const { a } = fakeTranscribers().transcribers;
    const running = bot(seams, { transcribers: () => ({ a }) });
    await running.start();
    await rounds.run();
    await vi.waitFor(async () => expect((await audioRow()).transcription_lease_until).toBeNull());
    await running.stop();
    expect(logs.mock.calls.flat().join('\n')).not.toMatch(/transcri/i);
    expect(await audioRow()).toMatchObject({
      transcription_a: { model: 'model-a-fake' },
      transcription_b: null,
      transcription_b_attempts: 0,
      transcription_b_error: null
    });
  });
});

const audioRow = () => db('wa_messages').where({ slug: SLUG, id: 'AUDIO-1' }).first();

async function seedAudio(): Promise<void> {
  await db('wa_messages').where({ slug: SLUG }).del();
  await db('wa_messages').insert({
    slug: SLUG,
    chat_jid: '15550100001@s.whatsapp.net',
    id: 'AUDIO-1',
    from_me: false,
    ts: new Date(),
    type: 'audio',
    mime: 'audio/ogg',
    media_status: 'downloaded',
    audio: Buffer.from('ogg'),
    raw: JSON.stringify({})
  });
}

/** The bot's transcription round runs every 30 s; this lets a test run it on demand. */
function captureTranscribeRound(): { run: () => Promise<void> } {
  const realSetInterval = globalThis.setInterval;
  let round: (() => void) | undefined;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
    if (ms === 30_000) {
      round = fn;
    }
    return realSetInterval(fn, ms);
  }) as typeof setInterval);
  const claims = vi.mocked(transcribeNext).mock.results;
  return {
    run: async () => {
      const before = claims.length;
      round!();
      // The round is fire-and-forget: it is over when a claim finds nothing left.
      await vi.waitFor(async () => {
        const outcomes = await Promise.all(claims.slice(before).map(r => r.value as Promise<unknown>));
        expect(outcomes).toContain(null);
      });
      // Let the rest of the round (after its last claim) run before asserting.
      await new Promise(resolve => setImmediate(resolve));
    }
  };
}
