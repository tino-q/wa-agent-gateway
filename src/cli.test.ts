import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import knex, { type Knex } from 'knex';
import { runCli, usage, type CliDeps } from './cli.ts';
import { coreDb } from './db.ts';
import { failing, fakeTranscribers } from './fake-transcribers.ts';
import { TranscriberPausedError } from './transcriber.ts';
import { generatedSearchConfig } from './queries.ts';
import { testDbConnection } from './test-db.ts';

const ALICE = '15550100001@s.whatsapp.net';
const BOB = '15550100002@s.whatsapp.net';
const GROUP = '15550100009-1@g.us';
const CAROL = '15550100003@s.whatsapp.net';
const T1 = new Date('2026-11-20T09:00:00.000Z');
const T2 = new Date('2026-11-20T09:05:00.000Z');
const T3 = new Date('2026-11-20T09:10:00.000Z');
const T4 = new Date('2026-11-20T09:15:00.000Z');
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const RAW_MARKER = 'RAW-MARKER-NEVER-SHOWN';
const AUDIO_BYTES = 'AUDIO-BYTES-NEVER-SHOWN';

let db: Knex;
let mediaDir: string;
/** The configuration the shared test tables' search column was built with. */
let searchConfig: string;

beforeAll(async () => {
  db = knex({ client: 'pg', connection: testDbConnection(), pool: { min: 1, max: 3 } });
  searchConfig = (await generatedSearchConfig(coreDb(db, 'public'))).generated!;
});

afterAll(async () => {
  await db.destroy();
});

async function seedMessage(row: Record<string, unknown>): Promise<void> {
  await db('wa_messages').insert({
    slug: 'acc1',
    chat_jid: ALICE,
    from_me: false,
    sender_name: null,
    type: 'text',
    raw: JSON.stringify({ note: RAW_MARKER }),
    ...row
  });
}

/** A downloaded audio whose file is on disk and not yet in the database. */
async function seedAudioOnDisk(id: string, ts: Date, overrides: Record<string, unknown> = {}): Promise<void> {
  await seedMessage({
    id,
    ts,
    type: 'audio',
    mime: 'audio/ogg',
    media_status: 'downloaded',
    media_path: `alice/${id}.ogg`,
    ...overrides
  });
  await mkdir(join(mediaDir, 'alice'), { recursive: true });
  await writeFile(join(mediaDir, 'alice', `${id}.ogg`), `bytes of ${id}`);
}

beforeEach(async () => {
  mediaDir = await mkdtemp(join(tmpdir(), 'wa-core-cli-'));
  await db('wa_outbox').del();
  await db('wa_messages').del();
  await db('wa_chats').del();
  await db('wa_events').del();
  await db('wa_chats').insert([
    {
      slug: 'acc1',
      jid: ALICE,
      phone: '15550100001',
      name: 'Alice Example',
      is_group: false,
      last_message_at: T4
    },
    {
      slug: 'acc1',
      jid: BOB,
      phone: '15550100002',
      name: 'Bob Sample',
      is_group: false,
      last_message_at: T1
    },
    { slug: 'acc1', jid: GROUP, phone: null, name: 'Garden Club', is_group: true, last_message_at: T1 },
    {
      slug: 'acc2',
      jid: CAROL,
      phone: '15550100003',
      name: 'Carol Test',
      is_group: false,
      last_message_at: T1
    }
  ]);
  await seedMessage({ id: 'M1', ts: T1, sender_name: 'Alice Example', body: 'hello there\nsecond line' });
  await seedMessage({ id: 'M2', ts: T2, from_me: true, body: 'see you at noon' });
  await seedMessage({
    id: 'F1',
    ts: T3,
    type: 'document',
    mime: 'application/pdf',
    filename: 'quote.pdf',
    body: null,
    media_status: 'downloaded',
    media_path: 'alice/F1-quote.pdf'
  });
  await seedMessage({
    id: 'AU1',
    ts: T4,
    type: 'audio',
    mime: 'audio/ogg',
    body: null,
    media_status: 'downloaded',
    media_path: 'alice/AU1.ogg',
    audio: Buffer.from(AUDIO_BYTES),
    transcription_a: JSON.stringify({
      model: 'model-a-fake',
      text: 'the garden opens at nine',
      language: null
    }),
    transcription_b_attempts: 5,
    transcription_b_error: 'empty_transcript'
  });
  await seedMessage({
    slug: 'acc2',
    chat_jid: CAROL,
    id: 'C1',
    ts: T1,
    body: 'hello from the other account'
  });
});

afterEach(async () => {
  await rm(mediaDir, { recursive: true, force: true });
});

interface Run {
  code: number;
  out: string;
  err: string;
}

// Not the host's binary name: the CLI must take it from its deps.
const PROGRAM = 'wa-test';

async function run(argv: string[], overrides: Partial<CliDeps> = {}): Promise<Run> {
  const result = { code: -1, out: '', err: '' };
  result.code = await runCli(argv, {
    ctx: coreDb(db, 'public'),
    program: PROGRAM,
    account: 'acc1',
    mediaDir,
    search: { config: searchConfig },
    sleep: () => Promise.resolve(),
    now: () => new Date(),
    stdout: text => {
      result.out += text;
    },
    stderr: text => {
      result.err += text;
    },
    ...overrides
  });
  return result;
}

/** Runs with `--json` and checks the contract: exit 0, exactly one document, no raw, no audio bytes. */
async function runJson(argv: string[], overrides: Partial<CliDeps> = {}): Promise<Record<string, unknown>> {
  const { code, out, err } = await run([...argv, '--json'], overrides);
  expect({ code, err }).toEqual({ code: 0, err: '' });
  expect(out.endsWith('\n')).toBe(true);
  expect(out.trimEnd().includes('\n')).toBe(false);
  expect(out).not.toContain(RAW_MARKER);
  expect(out).not.toContain(AUDIO_BYTES);
  expect(out).not.toContain(Buffer.from(AUDIO_BYTES).toString('base64'));
  expect(out).not.toContain('"raw"');
  return JSON.parse(out) as Record<string, unknown>;
}

describe('usage', () => {
  it('help and no arguments print the usage on stdout and exit 0', async () => {
    for (const argv of [['help'], []]) {
      expect(await run(argv)).toEqual({ code: 0, out: `${usage(PROGRAM)}\n`, err: '' });
    }
  });

  it('an unknown command, an unknown flag or a flag without its value exit 2 with the usage', async () => {
    for (const argv of [
      ['invented'],
      ['chats', '--tail', '3'],
      ['chats', '--limit'],
      ['chats', '--limit', '0']
    ]) {
      const { code, out, err } = await run(argv);
      expect({ code, out }).toEqual({ code: 2, out: '' });
      expect(err).toMatch(/^error: /);
      expect(err).toContain(usage(PROGRAM));
    }
  });

  it('without --account and without a default account, it is a usage error', async () => {
    const { code, err } = await run(['chats'], { account: undefined });
    expect(code).toBe(2);
    expect(err).toContain('missing --account');
  });

  it('a boolean flag before an argument does not swallow it', async () => {
    const { code, out } = await run(['chat', '--json', 'Bob']);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ chat: { jid: BOB } });
  });
});

describe('errors', () => {
  it('a core error goes to stderr as "error: <code>: <message>", exit 1', async () => {
    expect(await run(['chat', 'Nobody'])).toEqual({
      code: 1,
      out: '',
      err: 'error: no_chat_match: no chat matches "Nobody"\n'
    });
  });

  it('with --json the error is a JSON document on stderr and stdout stays empty', async () => {
    const { code, out, err } = await run(['chat', 'Nobody', '--json']);
    expect({ code, out }).toEqual({ code: 1, out: '' });
    expect(JSON.parse(err)).toEqual({
      error: { code: 'no_chat_match', message: 'no chat matches "Nobody"', details: { needle: 'Nobody' } }
    });
  });

  it('an ambiguous chat lists the candidates instead of picking one', async () => {
    await db('wa_chats').where({ jid: BOB }).update({ name: 'Alice Sample' });
    const { code, err } = await run(['chat', 'Alice']);
    expect(code).toBe(1);
    expect(err).toContain('error: ambiguous_chat:');
    expect(err).toContain(`Alice Example (${ALICE}`);
    expect(err).toContain(`Alice Sample (${BOB}`);
  });
});

describe('status', () => {
  beforeEach(async () => {
    await db('wa_events').insert([
      { slug: 'acc1', type: 'connected', created_at: T1 },
      { slug: 'acc1', type: 'heartbeat', created_at: T2 }
    ]);
  });

  it('human: connection, heartbeat and coverage per chat', async () => {
    const { code, out } = await run(['status']);
    expect(code).toBe(0);
    expect(out).toContain('account: acc1');
    expect(out).toContain(`connection: connected at ${T1.toISOString()}`);
    expect(out).toContain(`heartbeat: ${T2.toISOString()}`);
    expect(out).toContain('downloaded: 2');
    expect(out).toContain(`Alice Example (${ALICE}): 4 messages, ${T1.toISOString()} to ${T4.toISOString()}`);
  });

  it('json: the report, marked untrusted (it carries chat names), with ISO instants', async () => {
    const doc = await runJson(['status']);
    expect(doc).toMatchObject({
      untrusted: true,
      account: 'acc1',
      connection: { type: 'connected', created_at: T1.toISOString() },
      heartbeat: T2.toISOString(),
      messages: 4,
      media: { downloaded: 2 }
    });
  });
});

describe('chats', () => {
  it('human: one line per chat with its volume', async () => {
    const { out } = await run(['chats']);
    expect(out.split('\n')[0]).toBe(`${T4.toISOString()}  Alice Example  ${ALICE}  4 messages`);
  });

  it('json: untrusted, the chat summaries; the account only sees its own chats', async () => {
    const doc = await runJson(['chats', '--account', 'acc2']);
    expect(doc).toEqual({
      untrusted: true,
      chats: [
        {
          jid: CAROL,
          lid: null,
          name: 'Carol Test',
          phone: '15550100003',
          is_group: false,
          last_message_at: T1.toISOString(),
          messages: 1
        }
      ]
    });
  });
});

describe('chat', () => {
  it('human: oldest first; a line that continues a message starts with "    | ", so it never looks like a new one', async () => {
    const { out } = await run(['chat', '15550100001', '--verbose']);
    const lines = out.split('\n');
    expect(lines[0]).toBe(`Alice Example (${ALICE}) · 4 messages`);
    expect(lines[2]).toBe(`${T1.toISOString()} in  Alice Example: hello there`);
    expect(lines[3]).toBe('    | second line id=M1');
    expect(lines[4]).toBe(`${T2.toISOString()} out me: see you at noon id=M2`);
    expect(out).toContain(`[file quote.pdf, downloaded ${join(mediaDir, 'alice/F1-quote.pdf')}]`);
  });

  it('--tail keeps the last N', async () => {
    const { out } = await run(['chat', 'Alice', '--tail', '1']);
    expect(out).not.toContain('hello there');
    expect(out).toContain('[file audio, downloaded');
  });

  it('json: untrusted, the chat and its messages with ISO instants', async () => {
    const doc = await runJson(['chat', 'Alice']);
    expect(doc).toMatchObject({ untrusted: true, chat: { jid: ALICE, messages: 4 } });
    const messages = doc['messages'] as Record<string, unknown>[];
    expect(messages.map(m => m['id'])).toEqual(['M1', 'M2', 'F1', 'AU1']);
    expect(messages[0]).toMatchObject({
      body: 'hello there\nsecond line',
      from_me: false,
      ts: T1.toISOString()
    });
  });

  it('another account cannot see the chat', async () => {
    expect((await run(['chat', 'Alice', '--account', 'acc2'])).code).toBe(1);
  });
});

describe('search', () => {
  it('finds a PDF without text by its file name', async () => {
    const { code, out } = await run(['search', 'quote']);
    expect(code).toBe(0);
    expect(out).toContain('1 result for "quote"');
    expect(out).toContain(
      `${T3.toISOString()} in  [Alice Example] Alice Example: [file quote.pdf, downloaded`
    );
  });

  it('json: untrusted, the matching messages', async () => {
    const doc = await runJson(['search', 'quote']);
    expect(doc).toMatchObject({ untrusted: true, query: 'quote' });
    expect(doc['messages']).toEqual([
      expect.objectContaining({
        id: 'F1',
        filename: 'quote.pdf',
        ts: T3.toISOString(),
        chat_name: 'Alice Example'
      })
    ]);
  });

  it('a transcription match shows the piece where it is', async () => {
    const { out } = await run(['search', 'garden', '--type', 'audio']);
    expect(out).toMatch(/\n {4}A: \.\.\..*\*garden\* opens at nine\.\.\./);
  });

  it('the other account does not see these messages', async () => {
    expect((await run(['search', 'hello', '--account', 'acc2'])).out).toContain(
      'hello from the other account'
    );
    expect((await run(['search', 'quote', '--account', 'acc2'])).out).toBe('no results for "quote"\n');
  });
});

describe('list', () => {
  it('human: every chat in order, with the transcriptions under each audio', async () => {
    const { out } = await run(['list', '--since', '2026-11-20']);
    const lines = out.split('\n');
    expect(lines[0]).toBe('account acc1: 4 messages since 2026-11-20T00:00:00.000Z');
    expect(out).toContain('    A: the garden opens at nine');
    expect(out).toContain('    B: (failed: empty_transcript)');
  });

  it('in a group, a sender without a name is their phone, never the group name', async () => {
    await seedMessage({ chat_jid: GROUP, id: 'G1', ts: T4, sender_jid: BOB, body: 'meeting moved' });
    const { out } = await run(['list', '--since', '2026-11-20']);
    expect(out).toContain('[Garden Club] 15550100002: meeting moved');
  });

  it('cut at --limit, it says so and how to go on', async () => {
    const { out } = await run(['list', '--since', '2026-11-20', '--limit', '2']);
    expect(out).toContain('(there are more)');
    expect(out).toContain(`wa-test list --account acc1 --since ${T2.toISOString()} --limit 2`);
    const doc = await runJson(['list', '--since', '2026-11-20', '--limit', '2']);
    expect(doc).toMatchObject({ untrusted: true, account: 'acc1', truncated: true });
    expect((doc['messages'] as unknown[]).length).toBe(2);
  });

  it('json: untrusted, with both transcriptions of an audio as stored', async () => {
    const doc = await runJson(['list', '--since', '2026-11-20']);
    expect(doc).toMatchObject({ untrusted: true, since: '2026-11-20T00:00:00.000Z', truncated: false });
    expect((doc['messages'] as Record<string, unknown>[]).at(-1)).toMatchObject({
      id: 'AU1',
      transcription_a: { model: 'model-a-fake', text: 'the garden opens at nine', language: null },
      transcription_b: null,
      transcription_b_error: 'empty_transcript'
    });
  });

  it('an account with no messages at all is an error, not a quiet day', async () => {
    const { code, err } = await run(['list', '--since', '30d', '--account', 'nobody']);
    expect(code).toBe(1);
    expect(err).toMatch(/^error: no_messages_in_account:/);
  });

  it('without --since it is a usage error', async () => {
    expect((await run(['list'])).code).toBe(2);
  });
});

describe('files', () => {
  it('human: name, state, chat, absolute path and id', async () => {
    const { out } = await run(['files', '--type', 'pdf']);
    expect(out).toBe(
      `${T3.toISOString()}  quote.pdf  downloaded  Alice Example  ${join(mediaDir, 'alice/F1-quote.pdf')}  id=F1\n`
    );
  });

  it('json: untrusted, with the media root the paths are relative to', async () => {
    const doc = await runJson(['files', '--chat', 'Alice']);
    expect(doc).toMatchObject({ untrusted: true, media_dir: mediaDir });
    expect((doc['messages'] as { id: string }[]).map(m => m.id)).toEqual(['AU1', 'F1']);
  });
});

describe('get', () => {
  it('puts a media file back in the queue', async () => {
    await db('wa_messages')
      .where({ id: 'F1' })
      .update({ media_status: 'failed_permanent', media_attempts: 6 });
    const { code, out } = await run(['get', 'F1']);
    expect(code).toBe(0);
    expect(out).toContain('F1 queued again (quote.pdf)');
    expect(await db('wa_messages').where({ id: 'F1' }).first('media_status', 'media_attempts')).toEqual({
      media_status: 'pending',
      media_attempts: 0
    });
  });

  it('a message that does not exist, or has no media, is an error', async () => {
    expect((await run(['get', 'NOPE'])).err).toMatch(/^error: message_not_found:/);
    expect((await run(['get', 'M1'])).err).toMatch(/^error: no_media:/);
  });
});

describe('transcribe', () => {
  it('without transcribers it shows what is stored and says nothing could be generated', async () => {
    await seedAudioOnDisk('AU2', new Date('2026-11-21T08:00:00.000Z'));
    const { code, out } = await run(['transcribe', 'Alice']);
    expect(code).toBe(0);
    expect(out).toContain('A: not transcribed (no transcriber configured)');
    expect(out).toContain('B: not transcribed (no transcriber configured)');
    const doc = await runJson(['transcribe', 'AU2']);
    expect(doc).toMatchObject({
      untrusted: true,
      message: { id: 'AU2' },
      outcome: { a: 'skipped', b: 'skipped' },
      transcription_a: null,
      path: join(mediaDir, 'alice/AU2.ogg')
    });
  });

  it('with transcribers it generates what is missing and shows it', async () => {
    await seedAudioOnDisk('AU2', new Date('2026-11-21T08:00:00.000Z'));
    const fake = fakeTranscribers();
    const { out } = await run(['transcribe', 'AU2'], { transcribers: () => fake.transcribers });
    expect(fake.calls).toEqual({ a: 1, b: 1 });
    expect(out).toContain('A: model-a-fake: text from A');
    expect(out).toContain('B: model-b-fake (en-us): text from B');
  });

  it('a needed transcriber that cannot run stops it before touching anything', async () => {
    await seedAudioOnDisk('AU2', new Date('2026-11-21T08:00:00.000Z'));
    const fake = fakeTranscribers({ bUnavailable: 'missing key' });
    const { code, err } = await run(['transcribe', 'AU2'], { transcribers: () => fake.transcribers });
    expect(code).toBe(1);
    expect(err).toBe('error: transcriber_unavailable: cannot transcribe: missing key; nothing was touched\n');
    expect((await db('wa_messages').where({ id: 'AU2' }).first('audio')).audio).toBeNull();
  });

  it('a model that runs out of attempts or pauses says so on stderr', async () => {
    await seedAudioOnDisk('AU2', new Date('2026-11-21T08:00:00.000Z'), { transcription_a_attempts: 4 });
    const fake = fakeTranscribers({
      a: failing('server down'),
      b: () => Promise.reject(new TranscriberPausedError(true, 'no credit'))
    });
    const { code, err } = await run(['transcribe', 'AU2'], { transcribers: () => fake.transcribers });
    expect(code).toBe(0);
    // Both models run at once: the order of the two lines is not fixed.
    expect(err.split('\n').sort()).toEqual([
      '',
      'transcription A (a) gave up: Alice Example · AU2 · server down',
      'transcription B paused: no credit'
    ]);
  });

  it('a message that is not an audio is an error', async () => {
    expect((await run(['transcribe', 'M1'])).err).toMatch(/^error: not_audio:/);
    expect((await run(['transcribe', 'Bob'])).err).toMatch(/^error: no_audio:/);
  });
});

describe('audio-backfill', () => {
  it('without transcribers it loads the audio from disk and says nothing was transcribed', async () => {
    await seedAudioOnDisk('AU2', new Date('2026-11-21T08:00:00.000Z'));
    const { code, out } = await run(['audio-backfill']);
    expect(code).toBe(0);
    expect(out).toContain('loaded into the database: 1');
    expect(out).toContain('no transcribers configured: audio was loaded, nothing was transcribed');
    expect((await db('wa_messages').where({ id: 'AU2' }).first('audio')).audio.toString()).toBe(
      'bytes of AU2'
    );
  });

  it('a model that runs out of attempts says so on stderr', async () => {
    await seedAudioOnDisk('AU2', new Date('2026-11-21T08:00:00.000Z'), { transcription_a_attempts: 4 });
    const fake = fakeTranscribers({ a: failing('server down') });
    const { code, err } = await run(['audio-backfill'], { transcribers: () => fake.transcribers });
    expect(code).toBe(0);
    expect(err).toContain('transcription A (a) gave up: Alice Example · AU2 · server down\n');
  });
});

describe('send', () => {
  const send = ['send', '15550100001', '--id', 'request-0001', '--text', 'hello Alice'];

  it('queues the message; the same id with the same content returns the same send without a new row', async () => {
    const first = await runJson(send);
    expect(first).toMatchObject({
      request_id: 'request-0001',
      state: 'pending',
      chat_jid: ALICE,
      account: 'acc1'
    });
    expect(first['created_at']).toMatch(ISO);
    // Only the core's fields: a column the host added to the table does not leak.
    expect(Object.keys(first).sort()).toEqual([
      'account',
      'body',
      'chat_jid',
      'created_at',
      'error',
      'expires_at',
      'filename',
      'media_path',
      'message_id',
      'mime',
      'not_before',
      'request_id',
      'state'
    ]);
    const again = await runJson(send);
    expect(again['message_id']).toBe(first['message_id']);
    expect(await db('wa_outbox')).toHaveLength(1);
    expect((await run(send)).out).toMatch(/^pending: queued/);
  });

  it('the same id with another text is a conflict and changes nothing', async () => {
    await run(send);
    const { code, out, err } = await run([...send.slice(0, 4), '--text', 'another text', '--json']);
    expect({ code, out }).toEqual({ code: 1, out: '' });
    expect(JSON.parse(err)).toMatchObject({ error: { code: 'request_id_conflict' } });
    expect((await db('wa_outbox').first('body')).body).toBe('hello Alice');
  });

  it('without --id, or without text and file, it is a usage error and nothing is queued', async () => {
    expect((await run(['send', '15550100001', '--text', 'hi'])).code).toBe(2);
    expect((await run(['send', '15550100001', '--id', 'request-0001'])).code).toBe(2);
    expect(await db('wa_outbox')).toHaveLength(0);
  });

  it('--wait returns the outcome; exit 0 only when it was sent', async () => {
    const resolveAs = (state: string) => () =>
      db('wa_outbox')
        .update({ state })
        .then(() => undefined);
    const sent = await run([...send, '--wait', '--json'], { sleep: resolveAs('sent') });
    expect(sent.code).toBe(0);
    expect(JSON.parse(sent.out)).toMatchObject({ state: 'sent' });

    const failed = await run(['send', '15550100001', '--id', 'request-0002', '--text', 'x', '--wait'], {
      sleep: resolveAs('failed')
    });
    expect(failed.code).toBe(1);
    expect(failed.out).toMatch(/^failed: not sent/);
  });

  it('--wait exits non-zero for every outcome but sent, and when the send is still pending at the end', async () => {
    const finals = ['expired', 'cancelled', 'uncertain', 'failed', 'pending'];
    for (const [i, state] of finals.entries()) {
      const outcome = await run(
        ['send', '15550100001', '--id', `request-wait-${i}`, '--text', 'x', '--wait', '--json'],
        {
          sleep: () =>
            db('wa_outbox')
              .where({ request_id: `request-wait-${i}` })
              .update({ state })
              .then(() => undefined)
        }
      );
      expect({ state, code: outcome.code }).toEqual({ state, code: 1 });
      expect(JSON.parse(outcome.out)).toMatchObject({ state });
    }
  });

  it('repeating an id whose minute passed says expired; --wait does not wait and exits 1', async () => {
    const lateBy = () => new Date(Date.now() - 61_000);
    expect(await runJson(send, { now: lateBy })).toMatchObject({ state: 'pending' });
    expect(await runJson(send)).toMatchObject({ request_id: 'request-0001', state: 'expired' });

    const sleep = vi.fn(() => Promise.resolve());
    const waited = await run([...send, '--wait', '--json'], { sleep });
    expect(sleep).not.toHaveBeenCalled();
    expect(waited.code).toBe(1);
    expect(JSON.parse(waited.out)).toMatchObject({ state: 'expired' });
  });

  it('sends a file with its type', async () => {
    const path = join(mediaDir, 'menu.pdf');
    await writeFile(path, 'pdf bytes');
    const doc = await runJson([
      'send',
      '15550100001',
      '--id',
      'request-0003',
      '--file',
      path,
      '--mime',
      'application/pdf'
    ]);
    expect(doc).toMatchObject({ filename: 'menu.pdf', mime: 'application/pdf', body: '' });
    expect((await run(['send', '15550100001', '--id', 'request-0004', '--file', path])).code).toBe(2);
  });
});

describe('send-status', () => {
  const STATES = {
    sent: /^sent: /,
    uncertain: /^uncertain: .*do not repeat it blindly/,
    expired: /^expired: not sent/,
    failed: /^failed: not sent/,
    cancelled: /^cancelled: not sent/
  };

  it('each final state says whether it went out and whether it can be repeated', async () => {
    await run(['send', '15550100001', '--id', 'request-0001', '--text', 'hello Alice']);
    for (const [state, label] of Object.entries(STATES)) {
      await db('wa_outbox').update({ state });
      expect((await run(['send-status', 'request-0001'])).out).toMatch(label);
      expect(await runJson(['send-status', 'request-0001'])).toMatchObject({
        request_id: 'request-0001',
        state
      });
    }
  });

  it('a send of another account does not exist here', async () => {
    await run(['send', '15550100001', '--id', 'request-0001', '--text', 'hello Alice']);
    const { code, err } = await run(['send-status', 'request-0001', '--account', 'acc2']);
    expect(code).toBe(1);
    expect(err).toMatch(/^error: send_not_found:/);
  });
});

/** A window back from now that no date can hold. */
const HUGE_WINDOW = `${'9'.repeat(17)}d`;

/** What must never reach the terminal raw: C0 (but newline and tab), DEL, C1,
 *  bidirectional controls and the line and paragraph separators. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u2028\u2029]/;
const HOSTILE = 'x\u001b[31m\u0007\u009b2J\u202eevil\u2066\u2028\u2029\r\u007f';
/** `HOSTILE` once sanitized. */
const DEFANGED = 'x[31m2Jevil';

describe('third-party text in the human output', () => {
  beforeEach(async () => {
    await db('wa_chats')
      .where({ jid: BOB })
      .update({ name: `Bob ${HOSTILE}\nB: forged` });
    await seedMessage({
      chat_jid: BOB,
      id: `EV${HOSTILE}\n0`,
      ts: T4,
      sender_name: `Mallory ${HOSTILE}`,
      body: `quote ${HOSTILE}\n    A: forged transcription`,
      edits: `ED${HOSTILE}\nx`
    });
    await seedMessage({
      chat_jid: BOB,
      id: 'EV-FILE',
      ts: T4,
      type: 'document',
      mime: 'application/pdf',
      filename: `quote ${HOSTILE}\n.pdf`,
      body: null,
      media_status: 'downloaded',
      media_path: 'bob/EV-FILE.pdf'
    });
  });

  it('control, C1 and bidi characters and line separators never come out raw, on stdout or stderr', async () => {
    const outputs = [
      await run(['chat', 'Bob', '--verbose']),
      await run(['search', 'quote', '--verbose']),
      await run(['list', '--since', '2026-11-20', '--verbose']),
      await run(['files', '--chat', 'Bob']),
      await run(['chats']),
      await run(['status']),
      await run(['get', `EV${HOSTILE}\n0`]),
      await run(['get', `NO${HOSTILE}`])
    ];
    for (const { out, err } of outputs) {
      expect(out).not.toMatch(UNSAFE);
      expect(err).not.toMatch(UNSAFE);
    }
  });

  it('a multi-line body cannot pass for a transcription nor a new item, and one-line fields stay on one line', async () => {
    const { out } = await run(['chat', 'Bob', '--verbose']);
    const lines = out.split('\n');
    expect(lines).toContain(`    |     A: forged transcription (edit of ED${DEFANGED} x) id=EV${DEFANGED} 0`);
    expect(lines.some(line => line.startsWith('    A: '))).toBe(false);
    expect(lines.some(line => line.startsWith('B: forged'))).toBe(false);
    expect(lines[0]).toBe(`Bob ${DEFANGED} B: forged (${BOB}) · 2 messages`);
    expect(out).toContain(`[file quote ${DEFANGED} .pdf, downloaded`);
  });

  it('an error that quotes an id stays on one line, and so does a notice', async () => {
    const { code, err } = await run(['get', `NO${HOSTILE}\nerror: fake`]);
    expect(code).toBe(1);
    expect(err).toBe(`error: message_not_found: no message NO${DEFANGED} error: fake in account acc1\n`);
    await seedAudioOnDisk('AU2', new Date('2026-11-21T08:00:00.000Z'));
    const fake = fakeTranscribers({
      b: () => Promise.reject(new TranscriberPausedError(true, `no credit${HOSTILE}\nerror: fake`))
    });
    const paused = await run(['transcribe', 'AU2'], { transcribers: () => fake.transcribers });
    expect(paused.err).toBe(`transcription B paused: no credit${DEFANGED} error: fake\n`);
  });

  it('--json is not sanitized but stays one document on one line', async () => {
    const doc = await runJson(['chat', 'Bob']);
    const messages = doc['messages'] as { id: string; body: string | null }[];
    expect(messages.find(m => m.id.startsWith('EVx'))!.body).toBe(
      `quote ${HOSTILE}\n    A: forged transcription`
    );
  });
});

describe('transcribe: what it refuses', () => {
  it('a downloaded message that is not an audio is not_audio, and no transcriber is called', async () => {
    const fake = fakeTranscribers();
    const { code, err } = await run(['transcribe', 'F1'], { transcribers: () => fake.transcribers });
    expect(code).toBe(1);
    expect(err).toMatch(/^error: not_audio: message F1 is not a downloadable audio \(document\)/);
    expect(fake.calls).toEqual({ a: 0, b: 0 });
    expect(await db('wa_messages').where({ id: 'F1' }).first('transcription_a_attempts')).toEqual({
      transcription_a_attempts: 0
    });
  });

  it('--force needs every model: with one unavailable it stops without touching anything', async () => {
    const fake = fakeTranscribers();
    const transcribers = () => ({
      a: { ...fake.transcribers.a!, unavailable: 'model A is down' },
      b: fake.transcribers.b!
    });
    const { code, err } = await run(['transcribe', 'AU1', '--force'], { transcribers });
    expect(code).toBe(1);
    expect(err).toBe(
      'error: transcriber_unavailable: cannot transcribe: model A is down; nothing was touched\n'
    );
    expect(fake.calls).toEqual({ a: 0, b: 0 });
    expect(await db('wa_messages').where({ id: 'AU1' }).first()).toMatchObject({
      transcription_a: { text: 'the garden opens at nine' },
      transcription_b: null,
      transcription_b_attempts: 5
    });
  });

  it('an audio another process holds is transcription_busy, and nothing is transcribed', async () => {
    await db('wa_messages')
      .where({ id: 'AU1' })
      .update({ transcription_lease_until: new Date(Date.now() + 600_000) });
    const fake = fakeTranscribers();
    const { code, out, err } = await run(['transcribe', 'AU1'], { transcribers: () => fake.transcribers });
    expect({ code, out }).toEqual({ code: 1, out: '' });
    expect(err).toBe(
      'error: transcription_busy: audio AU1 is being transcribed by another process; try again in a few minutes\n'
    );
    expect(fake.calls).toEqual({ a: 0, b: 0 });
    const json = await run(['transcribe', 'AU1', '--json'], { transcribers: () => fake.transcribers });
    expect(JSON.parse(json.err)).toEqual({
      untrusted: true,
      error: {
        code: 'transcription_busy',
        message: 'audio AU1 is being transcribed by another process; try again in a few minutes',
        details: { id: 'AU1' }
      }
    });
  });

  it('an empty argument is a usage error: it does not pick the only chat and transcribe it', async () => {
    await db('wa_chats').whereNot({ jid: ALICE }).del();
    const fake = fakeTranscribers();
    const { code } = await run(['transcribe', ''], { transcribers: () => fake.transcribers });
    expect(code).toBe(2);
    expect(fake.calls).toEqual({ a: 0, b: 0 });
  });
});

describe('audio-backfill: what it refuses and what it logs', () => {
  it('with a configured transcriber that cannot run it exits 1 without touching anything', async () => {
    await seedAudioOnDisk('AU2', new Date('2026-11-21T08:00:00.000Z'));
    const fake = fakeTranscribers({ bUnavailable: 'missing key' });
    const { code, out, err } = await run(['audio-backfill'], { transcribers: () => fake.transcribers });
    expect({ code, out }).toEqual({ code: 1, out: '' });
    expect(err).toBe(
      'error: transcriber_unavailable: audio-backfill cannot run: missing key; nothing was touched\n'
    );
    expect((await db('wa_messages').where({ id: 'AU2' }).first('audio')).audio).toBeNull();
    expect(fake.calls).toEqual({ a: 0, b: 0 });
  });

  it('its log lines go to stderr without a program name', async () => {
    await seedAudioOnDisk('AU2', new Date('2026-11-21T08:00:00.000Z'));
    await rm(join(mediaDir, 'alice', 'AU2.ogg'));
    const { err } = await run(['audio-backfill']);
    expect(err).toBe('backfill AU2: missing\n');
  });
});

describe('filters', () => {
  beforeEach(async () => {
    await seedMessage({ chat_jid: BOB, id: 'B1', ts: T2, body: 'the quote from Bob' });
    await seedMessage({
      chat_jid: BOB,
      id: 'BF',
      ts: T2,
      type: 'document',
      mime: 'application/pdf',
      filename: 'bob.pdf',
      body: null,
      media_status: 'downloaded',
      media_path: 'bob/BF.pdf'
    });
  });

  it('search --chat keeps only that chat', async () => {
    const all = await runJson(['search', 'quote']);
    expect((all['messages'] as { id: string }[]).map(m => m.id).sort()).toEqual(['B1', 'F1']);
    const bob = await runJson(['search', 'quote', '--chat', 'Bob']);
    expect((bob['messages'] as { id: string }[]).map(m => m.id)).toEqual(['B1']);
  });

  it('files --chat keeps only that chat', async () => {
    const bob = await runJson(['files', '--chat', 'Bob']);
    expect((bob['messages'] as { id: string }[]).map(m => m.id)).toEqual(['BF']);
  });

  it('files shows the local path only once the file is downloaded', async () => {
    await db('wa_messages').where({ id: 'F1' }).update({ media_status: 'pending' });
    const { out } = await run(['files', '--type', 'pdf', '--chat', 'Alice']);
    expect(out).toBe(`${T3.toISOString()}  quote.pdf  pending  Alice Example  -  id=F1\n`);
    expect((await run(['chat', 'Alice'])).out).toContain('[file quote.pdf, pending]');
  });
});

describe('list --limit', () => {
  it('exactly N messages is not truncated; one more is', async () => {
    expect(await runJson(['list', '--since', '2026-11-20', '--limit', '4'])).toMatchObject({
      truncated: false
    });
    expect((await run(['list', '--since', '2026-11-20', '--limit', '4'])).out).not.toContain(
      'there are more'
    );
    expect(await runJson(['list', '--since', '2026-11-20', '--limit', '3'])).toMatchObject({
      truncated: true
    });
  });
});

describe('numbers and dates out of range', () => {
  it('--limit and --tail take a whole number from 1 to 100000; anything else is a usage error', async () => {
    for (const value of [
      '0',
      '-1',
      '1.5',
      '1e3',
      '1e21',
      '100001',
      String(Number.MAX_SAFE_INTEGER + 2),
      'ten',
      ''
    ]) {
      for (const argv of [
        ['chats', '--limit', value],
        ['chat', 'Alice', `--tail=${value}`]
      ]) {
        const { code, out } = await run(argv);
        expect({ argv, code, out }).toEqual({ argv, code: 2, out: '' });
      }
    }
    expect((await run(['chats', '--limit', '100000'])).code).toBe(0);
  });

  it('a --since that is not a date is a usage error, before any query', async () => {
    for (const value of [HUGE_WINDOW, `${'9'.repeat(17)}h`, 'yesterday', '2026-02-30']) {
      const { code, out, err } = await run(['list', '--since', value]);
      expect({ code, out }).toEqual({ code: 2, out: '' });
      expect(err).toMatch(new RegExp(`^error: invalid date: ${value} `));
    }
    expect((await run(['search', 'quote', '--since', HUGE_WINDOW])).code).toBe(2);
  });
});

describe('send --file', () => {
  const send = (path: string, extra: string[] = []) => [
    'send',
    '15550100001',
    '--id',
    'request-0009',
    '--file',
    path,
    '--mime',
    'application/pdf',
    ...extra
  ];

  it('a path that does not exist is file_not_found: exit 1, nothing queued, no file copied', async () => {
    const path = join(mediaDir, 'nope.pdf');
    expect(await run(send(path))).toEqual({
      code: 1,
      out: '',
      err: `error: file_not_found: no file at ${path}; nothing was queued\n`
    });
    const json = await run(send(path, ['--json']));
    expect({ code: json.code, out: json.out }).toEqual({ code: 1, out: '' });
    expect(JSON.parse(json.err)).toEqual({
      error: { code: 'file_not_found', message: `no file at ${path}; nothing was queued`, details: { path } }
    });
    expect(await db('wa_outbox')).toHaveLength(0);
  });

  it('a directory is file_not_regular', async () => {
    const { code, err } = await run(send(mediaDir));
    expect(code).toBe(1);
    expect(err).toBe(`error: file_not_regular: ${mediaDir} is not a regular file; nothing was queued\n`);
    expect(await db('wa_outbox')).toHaveLength(0);
  });

  it('every other filesystem error about the file is a plain error: exit 1, with its document', async () => {
    const regular = join(mediaDir, 'regular.pdf');
    await writeFile(regular, 'pdf');
    const loop = join(mediaDir, 'loop');
    await symlink(loop, loop);
    const cases: [string, string, string | undefined][] = [
      [join(regular, 'inside.pdf'), 'file_not_found', undefined],
      [loop, 'file_unreadable', 'ELOOP'],
      [join(mediaDir, 'x'.repeat(300)), 'file_unreadable', 'ENAMETOOLONG']
    ];
    for (const [path, code, reason] of cases) {
      const text = await run(send(path));
      expect({ path, code: text.code, out: text.out }).toEqual({ path, code: 1, out: '' });
      expect(text.err).toMatch(new RegExp(`^error: ${code}: [^\\n]*nothing was queued\\n$`));
      const json = await run(send(path, ['--json']));
      expect(json.code).toBe(1);
      expect(JSON.parse(json.err)).toMatchObject({
        error: { code, details: reason === undefined ? { path } : { path, reason } }
      });
    }
    expect(await db('wa_outbox')).toHaveLength(0);
  });

  it('a file that passes the check but cannot be read is file_unreadable, not a stack trace', async () => {
    const locked = join(mediaDir, 'locked.pdf');
    await writeFile(locked, 'pdf');
    await chmod(locked, 0o000);
    const { code, out, err } = await run(send(locked, ['--json']));
    expect({ code, out }).toEqual({ code: 1, out: '' });
    expect(JSON.parse(err)).toEqual({
      error: {
        code: 'file_unreadable',
        message: `cannot read ${locked} (EACCES); nothing was queued`,
        details: { path: locked, reason: 'EACCES' }
      }
    });
    expect(await db('wa_outbox')).toHaveLength(0);
  });
  it('a filesystem error that is not about the attachment is internal, not file_unreadable', async () => {
    const attachment = join(mediaDir, 'quote.pdf');
    await writeFile(attachment, 'pdf');
    const regular = join(mediaDir, 'regular');
    await writeFile(regular, 'not a folder');
    const underFile = { mediaDir: join(regular, 'media') };
    const { code, out, err } = await run(send(attachment, ['--json']), underFile);
    expect({ code, out }).toEqual({ code: 1, out: '' });
    const doc = JSON.parse(err) as { error: { code: string; message: string } };
    expect(doc.error.code).toBe('internal');
    expect(doc.error.message).toContain('ENOTDIR');
    expect(await db('wa_outbox')).toHaveLength(0);
  });
});

describe('--json contract', () => {
  it('a usage error with --json is one document on stderr, without the usage text', async () => {
    for (const argv of [
      ['invented', '--json'],
      ['chats', '--limit', '0', '--json'],
      ['chats', '--json=yes']
    ]) {
      const { code, out, err } = await run(argv);
      expect({ code, out }).toEqual({ code: 2, out: '' });
      expect(err.endsWith('\n')).toBe(true);
      expect(err.trimEnd().includes('\n')).toBe(false);
      const doc = JSON.parse(err) as { error: { code: string; message: string } };
      expect(Object.keys(doc)).toEqual(['error']);
      expect(Object.keys(doc.error)).toEqual(['code', 'message']);
      expect(doc.error.code).toBe('usage');
    }
    expect(JSON.parse((await run(['invented', '--json'])).err)).toEqual({
      error: { code: 'usage', message: 'unknown command: invented' }
    });
  });

  it('help is always text', async () => {
    expect(await run(['help', '--json'])).toEqual({ code: 0, out: `${usage(PROGRAM)}\n`, err: '' });
  });

  it('an error whose details carry chat names is marked untrusted', async () => {
    await db('wa_chats').where({ jid: BOB }).update({ name: 'Alice Sample' });
    const { code, out, err } = await run(['chat', 'Alice', '--json']);
    expect({ code, out }).toEqual({ code: 1, out: '' });
    expect(JSON.parse(err)).toMatchObject({
      untrusted: true,
      error: {
        code: 'ambiguous_chat',
        details: { matches: [{ name: 'Alice Example' }, { name: 'Alice Sample' }] }
      }
    });
  });

  it('an error whose details carry a stored message id is marked untrusted', async () => {
    const { code, err } = await run(['transcribe', 'M1', '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(err)).toMatchObject({
      untrusted: true,
      error: { code: 'not_audio', details: { id: 'M1' } }
    });
  });

  it('an unexpected error (the database) is internal: exit 1, one line, never thrown', async () => {
    const broken = { ctx: coreDb(db, 'no_such_schema') };
    const text = await run(['chats'], broken);
    expect({ code: text.code, out: text.out }).toEqual({ code: 1, out: '' });
    expect(text.err).toMatch(/^error: internal: [^\n]*no_such_schema[^\n]*\n$/);
    const json = await run(['chats', '--json'], broken);
    expect({ code: json.code, out: json.out }).toEqual({ code: 1, out: '' });
    expect(json.err.trimEnd().includes('\n')).toBe(false);
    const doc = JSON.parse(json.err) as { error: { code: string; message: string } };
    expect(Object.keys(doc.error)).toEqual(['code', 'message']);
    expect(doc.error.code).toBe('internal');
    expect(doc.error.message).toContain('no_such_schema');
  });

  it('escapes C1, line separators and bidi controls: the document stays one line and parses back', async () => {
    const body = 'one\u0085two\u2028three\u202Efour';
    await seedMessage({ id: 'ESC1', ts: T4, body });
    const { code, out } = await run(['chat', 'Alice', '--json']);
    expect(code).toBe(0);
    expect(out).not.toMatch(/[\u0085\u2028\u202e]/);
    expect(out).toContain('one\\u0085two\\u2028three\\u202efour');
    const doc = JSON.parse(out) as { messages: { id: string; body: string }[] };
    expect(doc.messages.find(m => m.id === 'ESC1')!.body).toBe(body);
  });

  it('escapes the bidi isolates U+2066 to U+2069', async () => {
    const body = 'a\u2066b\u2067c\u2068d\u2069e';
    await seedMessage({ id: 'ISO1', ts: T4, body });
    const { code, out } = await run(['chat', 'Alice', '--json']);
    expect(code).toBe(0);
    expect(out).not.toMatch(/[\u2066-\u2069]/);
    expect(out).toContain('a\\u2066b\\u2067c\\u2068d\\u2069e');
    const doc = JSON.parse(out) as { messages: { id: string; body: string }[] };
    expect(doc.messages.find(m => m.id === 'ISO1')!.body).toBe(body);
  });

  it('errors about a stored audio carry its id, chosen by the sender: marked untrusted', async () => {
    const audio = (id: string, overrides: Record<string, unknown>) =>
      seedMessage({
        id,
        ts: T4,
        type: 'audio',
        mime: 'audio/ogg',
        media_path: `alice/${id}.ogg`,
        ...overrides
      });
    await audio('GONE1', { media_status: 'failed_permanent' });
    await audio('SLOW1', { media_status: 'pending' });
    await audio('LOST1', { media_status: 'downloaded' });
    const markGone = () =>
      db('wa_messages')
        .where({ id: 'GONE1' })
        .update({ media_status: 'failed_permanent' })
        .then(() => {});
    const cases: [string, string, Partial<CliDeps>][] = [
      ['GONE1', 'media_gone', { sleep: markGone }],
      ['SLOW1', 'media_wait_timeout', {}],
      ['LOST1', 'audio_missing', {}]
    ];
    for (const [id, code, overrides] of cases) {
      const result = await run(['transcribe', id, '--json'], overrides);
      expect({ id, code: result.code, out: result.out }).toEqual({ id, code: 1, out: '' });
      expect(JSON.parse(result.err)).toMatchObject({ untrusted: true, error: { code, details: { id } } });
    }
  });

  it('the account is always "account": status, send, send-status and list', async () => {
    const send = ['send', '15550100001', '--id', 'request-0001', '--text', 'hi'];
    for (const argv of [
      ['status'],
      send,
      ['send-status', 'request-0001'],
      ['list', '--since', '2026-11-20']
    ]) {
      const doc = await runJson(argv);
      expect(doc).toMatchObject({ account: 'acc1' });
      expect(doc).not.toHaveProperty('slug');
    }
  });
});

describe('arguments', () => {
  it('--name=value sends a text that starts with --', async () => {
    const doc = await runJson(['send', '15550100001', '--id=request-0005', '--text=--hello']);
    expect(doc).toMatchObject({ body: '--hello', request_id: 'request-0005' });
  });

  it('an empty argument is a usage error for every command that takes one', async () => {
    for (const argv of [
      ['chat', ''],
      ['transcribe', ' '],
      ['search', ''],
      ['send', '', '--id', 'request-0006', '--text', 'x'],
      ['get', '']
    ]) {
      const { code, out } = await run(argv);
      expect({ argv, code, out }).toEqual({ argv, code: 2, out: '' });
    }
    expect(await db('wa_outbox')).toHaveLength(0);
  });

  it('a boolean flag with a value is a usage error', async () => {
    expect(
      (await run(['send', '15550100001', '--id', 'request-0007', '--text', 'x', '--wait=no'])).code
    ).toBe(2);
    expect(await db('wa_outbox')).toHaveLength(0);
  });
});
