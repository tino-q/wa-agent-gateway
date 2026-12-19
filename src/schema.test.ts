/**
 * All of the core's SQL is qualified with the configured schema.
 *
 * The tables of the walk-through are copies of the `public` ones in another
 * schema, and the `public` ones must stay untouched. The test database may not
 * allow creating schemas, so the separate schema is the session's temporary one
 * (`pg_temp_N`), over a connection with ONE session whose `search_path` points
 * to a schema that does not exist. Postgres always looks in the temporary schema
 * first, so an unqualified table would not fail: that is why every statement
 * the connection runs is recorded, and the test requires every mention of a
 * core table to carry the schema in front.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WAMessage } from 'baileys';
import { audioBackfill } from './audio-backfill.ts';
import { createBot } from './bot.ts';
import { coreDb, type CoreDb } from './db.ts';
import { drainMediaQueue } from './drainer.ts';
import { fakeTranscribers } from './fake-transcribers.ts';
import { ingestBatch, ingestChats, type IngestDeps } from './ingest.ts';
import { dispatchNext, enqueueText, outgoingStatus } from './outbox.ts';
import {
  assertSearchConfig,
  chatMessages,
  findChats,
  findMessage,
  findMessageByKey,
  lastAudio,
  lastMessageAt,
  listChats,
  listFiles,
  messagesSince,
  parseSearchConfig,
  searchMessages,
  generatedSearchConfig,
  statusReport
} from './queries.ts';
import {
  heartbeat,
  logEvent,
  markEdited,
  markRevoked,
  phoneJidForLid,
  requeueFailedMedia,
  requeueMedia
} from './store.ts';
import {
  claimTranscriptionByKey,
  loadAudioFromDisk,
  transcribeJob,
  transcribeNext,
  TRANSCRIPTION_MAX_ATTEMPTS,
  type Exhausted
} from './transcription.ts';
import { testDbConnection } from './test-db.ts';

const TABLES = ['wa_chats', 'wa_events', 'wa_messages', 'wa_outbox'];
const SLUG = 'acc1';
const CHAT = '15550100001@s.whatsapp.net';
const NOW = new Date('2026-12-01T10:00:00.000Z');

let admin: Knex;
let isolated: Knex;
let ctx: CoreDb;
let mediaDir: string;
const statements: string[] = [];

/** Every row of the `public` tables: the snapshot that must not change. */
async function publicRows(): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const name of TABLES) {
    const result = (await admin.raw('select to_jsonb(t) as row from ??.?? t', ['public', name])) as {
      rows: { row: unknown }[];
    };
    out[name] = result.rows
      .map(r => r.row)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return out;
}

/** Mentions of a core table that are not qualified with `schema`. */
function unqualified(sql: string, schema: string): string[] {
  const qualified = new RegExp(`"${schema}"\\."wa_(chats|events|messages|outbox)"`, 'g');
  return sql.replace(qualified, '').match(/\bwa_(chats|events|messages|outbox)\b/g) ?? [];
}

function incoming(id: string, message: WAMessage['message'], seconds: number): WAMessage {
  return {
    key: { remoteJid: CHAT, id, fromMe: false },
    message,
    messageTimestamp: Math.floor(NOW.getTime() / 1000) + seconds,
    pushName: 'Alex Rivera'
  };
}

beforeAll(async () => {
  const connection = testDbConnection();
  admin = knex({ client: 'pg', connection, pool: { min: 0, max: 1 } });
  // A single session, never recycled: the temporary schema lives as long as it does.
  isolated = knex({
    client: 'pg',
    connection,
    searchPath: ['wa_core_no_such_schema'],
    pool: { min: 1, max: 1, idleTimeoutMillis: 600_000 }
  });
  for (const name of TABLES) {
    await isolated.raw('create temp table ?? (like ??.?? including all)', [name, 'public', name]);
  }
  const temp = (await isolated.raw('select nspname from pg_namespace where oid = pg_my_temp_schema()')) as {
    rows: { nspname: string }[];
  };
  ctx = coreDb(isolated, temp.rows[0]!.nspname);
  // The copied search column keeps the host's configuration; the core's tests use `simple`.
  // Whatever the configuration is called, qualified or not ('pg_catalog.spanish').
  const { expression } = await generatedSearchConfig(ctx);
  const simple = expression!.replaceAll(/'[^']*'::regconfig/g, "'simple'::regconfig");
  await isolated.raw(
    `alter table ??.?? drop column search, add column search tsvector generated always as (${simple}) stored`,
    [ctx.schema, 'wa_messages']
  );
  isolated.on('query', (query: { sql: string }) => statements.push(query.sql));
  mediaDir = await mkdtemp(join(tmpdir(), 'wa-core-schema-'));
});

afterAll(async () => {
  for (const name of TABLES) {
    await isolated.raw('drop table if exists ??.??', [ctx.schema, name]);
  }
  await isolated.destroy();
  await admin.destroy();
  await rm(mediaDir, { recursive: true, force: true });
});

describe('configurable schema', () => {
  it('the statement log catches an unqualified table', async () => {
    await isolated('wa_messages').count();
    expect(unqualified(statements.pop()!, ctx.schema)).toEqual(['wa_messages']);
    await isolated.withSchema(ctx.schema).table('wa_messages').count();
    expect(unqualified(statements.pop()!, ctx.schema)).toEqual([]);
  });

  it('a schema that is not a simple identifier is rejected at the boundary', () => {
    for (const bad of ['', 'Public', 'a-b', 'x;drop', '1abc', 'a.b']) {
      expect(() => coreDb(isolated, bad)).toThrow('invalid schema');
    }
    expect(() =>
      createBot({
        db: isolated,
        schema: 'bad schema',
        account: SLUG,
        authDir: mediaDir,
        mediaDir,
        transcribers: () => fakeTranscribers().transcribers
      })
    ).toThrow('invalid schema');
  });

  it('every core module with SQL works on the configured schema', async () => {
    const before = await publicRows();
    statements.length = 0;
    const ingest: IngestDeps = {
      ...ctx,
      slug: SLUG,
      resolvePn: () => Promise.resolve(null),
      chatName: () => null,
      now: () => NOW
    };

    // Ingestion: a history-sync chat, a text, a document, an audio, an edit and a revoke.
    expect(await ingestChats(ingest, [{ id: '15550100099@lid', name: 'Alex by LID' }])).toBe(1);
    const counters = await ingestBatch(ingest, [
      incoming('T1', { conversation: 'the plan for the party' }, 0),
      incoming('D1', { documentMessage: { mimetype: 'application/pdf', fileName: 'party.pdf' } }, 10),
      incoming('A1', { audioMessage: { mimetype: 'audio/ogg; codecs=opus' } }, 20),
      incoming(
        'E1',
        {
          protocolMessage: {
            type: 14,
            key: { remoteJid: CHAT, id: 'T1', fromMe: false },
            editedMessage: { conversation: 'the corrected plan for the party' }
          }
        },
        30
      ),
      incoming('R0', { conversation: 'to be deleted' }, 40),
      incoming('R1', { protocolMessage: { type: 0, key: { remoteJid: CHAT, id: 'R0', fromMe: false } } }, 50)
    ]);
    expect(counters).toMatchObject({ inserted: 4, edit: 1, revoke: 1, error: 0 });
    const key = { slug: SLUG, chat_jid: CHAT, id: 'T1', from_me: false };
    expect(await markEdited(ctx, key, NOW)).toBe(1);
    expect(await markRevoked(ctx, key, NOW)).toBe(1);
    await isolated
      .withSchema(ctx.schema)
      .table('wa_chats')
      .where({ slug: SLUG, jid: CHAT })
      .update({ lid: '1@lid' });
    expect(await phoneJidForLid(ctx, SLUG, '1@lid')).toBe(CHAT);

    // Media queue: claim, download, failure and requeue.
    const drained = await drainMediaQueue({
      ...ctx,
      slug: SLUG,
      root: mediaDir,
      now: () => NOW,
      download: job =>
        job.id === 'A1' ? Promise.resolve(Buffer.from('ogg')) : Promise.reject(new Error('socket hang up'))
    });
    expect(drained).toEqual({ downloaded: 1, failed: 1 });
    const docKey = { slug: SLUG, chat_jid: CHAT, id: 'D1', from_me: false };
    expect(await requeueFailedMedia(ctx, docKey)).toBe(1);
    expect(await requeueMedia(ctx, SLUG, 'D1')).toBe(1);

    // Transcription: the worker, the manual claim and loading from disk.
    const { transcribers } = fakeTranscribers();
    const transcription = { ...ctx, transcribers, now: () => NOW };
    expect(await transcribeNext(transcription, SLUG)).toEqual({ a: 'ok', b: 'ok' });
    const audioKey = { slug: SLUG, chat_jid: CHAT, id: 'A1', from_me: false };
    const job = await claimTranscriptionByKey(ctx, audioKey, NOW, true);
    expect(job).not.toBeNull();
    expect(await transcribeJob(transcription, job!, true)).toEqual({ a: 'ok', b: 'ok' });
    await isolated.withSchema(ctx.schema).table('wa_messages').where(audioKey).update({ audio: null });
    expect(await loadAudioFromDisk(ctx, audioKey, join(mediaDir, 'missing.ogg'))).toBe('missing');
    const backfill = await audioBackfill({ ...transcription, mediaDir }, SLUG);
    expect(backfill).toMatchObject({ loaded: 1, shaMismatch: 0 });

    // Reads.
    expect(await listChats(ctx, SLUG)).toHaveLength(2);
    expect((await findChats(ctx, SLUG, 'Alex')).map(c => c.jid)).toContain(CHAT);
    expect(await chatMessages(ctx, SLUG, CHAT, 10)).toHaveLength(5);
    expect((await searchMessages(ctx, SLUG, 'corrected', {}, 'simple')).map(m => m.id)).toEqual(['E1']);
    expect((await searchMessages(ctx, SLUG, 'text', { type: 'audio' }, 'simple'))[0]).toMatchObject({
      id: 'A1',
      snippet_a: expect.stringContaining('*text*') as unknown
    });
    expect((await listFiles(ctx, SLUG)).map(m => m.id).sort()).toEqual(['A1', 'D1']);
    expect(await messagesSince(ctx, SLUG, NOW, 10)).toHaveLength(5);
    expect(await lastMessageAt(ctx, SLUG)).toEqual(new Date(NOW.getTime() + 40_000));
    expect(await findMessage(ctx, SLUG, 'D1')).toMatchObject({ filename: 'party.pdf' });
    expect(await findMessageByKey(ctx, SLUG, docKey)).toMatchObject({ id: 'D1' });
    expect(await lastAudio(ctx, SLUG, CHAT)).toMatchObject({ id: 'A1' });

    // A failure that uses up A's attempts, with the lease renewed while it runs:
    // records the failure and looks up the chat name for the notice.
    await isolated
      .withSchema(ctx.schema)
      .table('wa_messages')
      .where(audioKey)
      .update({ transcription_a: null, transcription_a_attempts: TRANSCRIPTION_MAX_ATTEMPTS - 1 });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => (release = resolve));
    const exhausted: Exhausted[] = [];
    const failingDeps = {
      ...ctx,
      transcribers: fakeTranscribers({
        a: async () => {
          await blocked;
          throw new Error('model down');
        }
      }).transcribers,
      now: () => NOW,
      onExhausted: (e: Exhausted) => exhausted.push(e)
    };
    const retry = await claimTranscriptionByKey(ctx, audioKey, NOW, false);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const running = transcribeJob(failingDeps, retry!);
      const renewals = statements.length;
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(statements.slice(renewals).some(sql => sql.includes('transcription_lease_until'))).toBe(true);
      release();
      expect(await running).toMatchObject({ a: 'failed' });
    } finally {
      vi.useRealTimers();
    }
    expect(exhausted).toMatchObject([{ slot: 'a', id: 'A1', reason: 'model down' }]);

    // Sending: enqueue, dispatch (with the host hook) and check.
    await enqueueText(
      ctx,
      { slug: SLUG, requestId: 'schema-test-1', phone: '15550100001', text: 'hello' },
      NOW
    );
    const sent: string[] = [];
    await dispatchNext({
      ...ctx,
      slug: SLUG,
      now: () => NOW,
      send: job => {
        sent.push(job.request_id);
        return Promise.resolve({ key: { remoteJid: job.chat_jid, id: job.message_id, fromMe: true } });
      },
      archive: () => Promise.resolve(),
      beforeDispatch: async trx => {
        await trx.raw('select 1');
      }
    });
    expect(sent).toEqual(['schema-test-1']);
    expect(await outgoingStatus(ctx, SLUG, 'schema-test-1')).toMatchObject({ state: 'sent' });
    // A pending order that already expired is marked when checked.
    await enqueueText(
      ctx,
      { slug: SLUG, requestId: 'schema-test-2', phone: '15550100001', text: 'late' },
      new Date(NOW.getTime() - 120_000)
    );
    expect(await outgoingStatus(ctx, SLUG, 'schema-test-2')).toMatchObject({ state: 'expired' });

    // Telemetry and status.
    await heartbeat(ctx, SLUG, 'connected');
    await logEvent(ctx, { slug: SLUG, type: 'connected' });
    const report = await statusReport(ctx, SLUG);
    expect(report).toMatchObject({ messages: 5, connection: { type: 'connected' } });
    expect(report.heartbeat).not.toBeNull();

    expect(statements.length).toBeGreaterThan(30);
    expect(statements.flatMap(sql => unqualified(sql, ctx.schema))).toEqual([]);
    expect(await publicRows()).toEqual(before);
  });
});

describe('search configuration', () => {
  it('reads the configuration from the generated expression, in the forms Postgres returns', () => {
    const column = (config: string) =>
      `to_tsvector(${config}::regconfig, ((COALESCE(body, ''::text) || ' '::text) || COALESCE(translate(filename, '._-'::text, '   '::text), ''::text)))`;
    expect(parseSearchConfig(column("'english'"))).toBe('english');
    expect(parseSearchConfig(column("'pg_catalog.english'"))).toBe('english');
    expect(parseSearchConfig(column("'simple'"))).toBe('simple');
    expect(parseSearchConfig(column("'my_schema.en_us'"))).toBe('my_schema.en_us');
    expect(
      parseSearchConfig(
        "(to_tsvector('english'::regconfig, COALESCE(body, ''::text)) || to_tsvector('english'::regconfig, COALESCE(filename, ''::text)))"
      )
    ).toBe('english');
    expect(
      parseSearchConfig(
        "(to_tsvector('simple'::regconfig, body) || to_tsvector('english'::regconfig, filename))"
      )
    ).toBeNull();
    expect(parseSearchConfig('to_tsvector(body)')).toBeNull();
  });

  it('accepts the configuration the column was built with and rejects another, naming both', async () => {
    await expect(assertSearchConfig(ctx, 'simple')).resolves.toBeUndefined();
    await expect(assertSearchConfig(ctx, 'pg_catalog.simple')).resolves.toBeUndefined();
    // Compared as regconfig, not as text: another spelling of the same name is not a rejection.
    await expect(assertSearchConfig(ctx, 'PG_CATALOG.SIMPLE')).resolves.toBeUndefined();
    await expect(assertSearchConfig(ctx, 'no_such_config')).rejects.toThrow(
      `search is configured with 'no_such_config' but ${ctx.schema}.wa_messages.search is built with 'simple'`
    );
    await expect(assertSearchConfig(ctx, 'english')).rejects.toThrow(
      `search is configured with 'english' but ${ctx.schema}.wa_messages.search is built with 'simple'`
    );
    await expect(assertSearchConfig(coreDb(isolated, 'no_such_schema'), 'simple')).rejects.toThrow(
      'missing column'
    );
  });
});
