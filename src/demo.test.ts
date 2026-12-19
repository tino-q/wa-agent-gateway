/**
 * The demo archive, read back through the CLI the way a user would after
 * `wa-agent-gateway demo seed`. Runs in a schema of its own (not `public`,
 * which the core's tests empty).
 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, schemaPool } from '../test/helpers.ts';
import { runCli } from './cli.ts';
import { coreDb, type CoreDb } from './db.ts';
import { seedDemo, type DemoSummary } from './demo.ts';
import { migrate } from './migrate.ts';

const NOW = new Date('2026-12-01T12:00:00.000Z');

let db: Knex;
let ctx: CoreDb;
let mediaDir: string;
let first: DemoSummary;
const schemas = schemaPool(() => db);

beforeAll(async () => {
  db = connect();
  const schema = schemas.next();
  await migrate(db, { schema });
  ctx = coreDb(db, schema);
  mediaDir = await mkdtemp(join(tmpdir(), 'wa-demo-'));
  first = await seedDemo(ctx, { account: 'demo', mediaDir, now: NOW });
});

afterAll(async () => {
  await schemas.dropAll();
  await db.destroy();
  await rm(mediaDir, { recursive: true, force: true });
});

async function cli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const result = { code: -1, out: '', err: '' };
  result.code = await runCli(argv, {
    ctx,
    program: 'wa-agent-gateway',
    account: 'demo',
    mediaDir,
    sleep: () => Promise.resolve(),
    now: () => NOW,
    stdout: text => {
      result.out += text;
    },
    stderr: text => {
      result.err += text;
    }
  });
  return result;
}

async function json(argv: string[]): Promise<Record<string, unknown>> {
  const { code, out, err } = await cli([...argv, '--json']);
  expect({ code, err }).toEqual({ code: 0, err: '' });
  return JSON.parse(out) as Record<string, unknown>;
}

type Row = Record<string, unknown>;

describe('seedDemo', () => {
  it('loads three chats, twelve messages, two sends and three files', async () => {
    expect(first).toMatchObject({ account: 'demo', chats: 3, messages: 12, outbox: 2 });
    expect(first.files).toHaveLength(3);
    const pdf = await readFile(join(mediaDir, first.files.find(f => f.endsWith('quote.pdf'))!));
    expect(pdf.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
  });

  it('writes the files readable by their owner only', async () => {
    const modes = await Promise.all(first.files.map(async f => (await stat(join(mediaDir, f))).mode & 0o777));
    expect(modes).toEqual(first.files.map(() => 0o600));
  });

  it('finds the PDF by its file name although it has no text', async () => {
    const { messages } = (await json(['search', 'quote'])) as { messages: Row[] };
    // Alice's request mentions "quote" too; the PDF itself only matches by its name.
    expect(messages.map(m => [m['filename'], m['mime'], m['body']])).toContainEqual(['quote.pdf', 'application/pdf', null]);
  });

  it('gives each chat its own last activity, so chats lists them newest first', async () => {
    const { chats } = (await json(['chats'])) as { chats: Row[] };
    expect(chats.map(c => [c['name'], c['last_message_at']])).toEqual([
      ['Garden Club', '2026-12-01T11:05:00.000Z'],
      ['Bob Sample', '2026-12-01T10:30:00.000Z'],
      ['Alice Example', '2026-12-01T09:30:00.000Z']
    ]);
  });

  it('lists the PDF with files --type pdf', async () => {
    const { messages } = (await json(['files', '--type', 'pdf'])) as { messages: Row[] };
    expect(messages.map(m => m['filename'])).toEqual(['quote.pdf']);
  });

  it('shows the chat with Alice, edit included', async () => {
    const { messages } = (await json(['chat', 'Alice'])) as { messages: Row[] };
    expect(messages).toHaveLength(6);
    const original = messages.find(m => m['id'] === 'DEMO-A4');
    expect(original?.['edited_at']).not.toBeNull();
    expect(messages.find(m => m['edits'] === 'DEMO-A4')?.['body']).toContain('Thursday at 11');
  });

  it('lists everything since a date, with both transcriptions under the voice note', async () => {
    const result = (await json(['list', '--since', '2026-12-01'])) as { messages: Row[]; truncated: boolean };
    expect(result.truncated).toBe(false);
    expect(result.messages).toHaveLength(12);
    const voice = result.messages.find(m => m['type'] === 'audio')!;
    expect(voice['transcription_a']).toMatchObject({ model: 'demo-model-a' });
    expect(voice['transcription_b']).toMatchObject({ model: 'demo-model-b' });
    expect(result.messages.find(m => m['id'] === 'DEMO-B3')?.['revoked_at']).not.toBeNull();
  });

  it('answers status and send-status', async () => {
    const status = await json(['status']);
    expect(status).toMatchObject({ account: 'demo', messages: 12 });
    expect(await json(['send-status', 'demo-sent-0001'])).toMatchObject({ state: 'sent' });
    expect(await json(['send-status', 'demo-expired-0001'])).toMatchObject({ state: 'expired' });
  });

  it('is idempotent: a second run leaves the same counts', async () => {
    const again = await seedDemo(ctx, { account: 'demo', mediaDir, now: new Date(NOW.getTime() + 3_600_000) });
    expect(again).toEqual(first);
    expect((await json(['list', '--since', '2026-12-01'])).messages).toHaveLength(12);
  });
});
