import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { isFileType, resolveChat, statusReport } from './queries.ts';
import { testDbConnection } from './test-db.ts';

let db: Knex;
const ctx = () => ({ db, schema: 'public' });

function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  );
}

beforeAll(() => {
  db = knex({
    client: 'pg',
    connection: testDbConnection(),
    pool: { min: 1, max: 2 }
  });
});
afterAll(async () => {
  await db.destroy();
});
beforeEach(async () => {
  await db('wa_messages').del();
  await db('wa_chats').del();
  await db('wa_chats').insert([
    {
      slug: 'acc1',
      jid: '15550100001@s.whatsapp.net',
      phone: '15550100001',
      name: 'Alice Walker',
      is_group: false
    },
    {
      slug: 'acc1',
      jid: '15550100002@s.whatsapp.net',
      phone: '15550100002',
      name: 'Alice Brown',
      is_group: false
    },
    { slug: 'acc1', jid: '15550100009-1@g.us', phone: null, name: 'Book Club', is_group: true },
    {
      slug: 'acc2',
      jid: '15550100003@s.whatsapp.net',
      phone: '15550100003',
      name: 'Bob Stone',
      is_group: false
    }
  ]);
});

describe('isFileType', () => {
  it('accepts the file types and nothing an object inherits', () => {
    expect(['pdf', 'img', 'audio', 'video', 'doc'].every(isFileType)).toBe(true);
    expect(['constructor', 'toString', '__proto__', ''].some(isFileType)).toBe(false);
  });
});

describe('resolveChat', () => {
  it('finds a chat by a phone written with spaces and signs', async () => {
    const chat = await resolveChat(ctx(), 'acc1', '+1 555 010-0002');
    expect(chat).toMatchObject({ jid: '15550100002@s.whatsapp.net', name: 'Alice Brown', messages: 0 });
  });

  it("a caller's alias resolves to its phone, case-insensitively", async () => {
    const chat = await resolveChat(ctx(), 'acc1', 'Boss', { boss: '15550100001' });
    expect(chat.jid).toBe('15550100001@s.whatsapp.net');
  });

  it('without matches it throws no_chat_match with the needle; other accounts are not searched', async () => {
    const err = await errorOf(resolveChat(ctx(), 'acc1', 'Bob'));
    expect(err).toMatchObject({ code: 'no_chat_match', details: { needle: 'Bob' } });
  });

  it('with several candidates it does not pick: it throws ambiguous_chat with all of them', async () => {
    const err = await errorOf(resolveChat(ctx(), 'acc1', 'Alice'));
    expect(err).toMatchObject({ code: 'ambiguous_chat', details: { needle: 'Alice' } });
    const matches = (err as { details: { matches: { jid: string }[] } }).details.matches;
    expect(matches.map(c => c.jid).sort()).toEqual([
      '15550100001@s.whatsapp.net',
      '15550100002@s.whatsapp.net'
    ]);
  });

  it('a name inherited from Object (constructor, toString) is not an alias', async () => {
    for (const needle of ['constructor', 'toString']) {
      const err = await errorOf(resolveChat(ctx(), 'acc1', needle, { boss: '15550100001' }));
      expect(err).toMatchObject({ code: 'no_chat_match', details: { needle } });
    }
  });
});

describe('statusReport', () => {
  beforeEach(async () => {
    await db('wa_events').where({ slug: 'acc1' }).del();
    await db('wa_events').insert(
      [{ inserted: 4 }, { legacy_count: 3 }, { inserted: 1, legacy_count: 100 }].map(counters => ({
        slug: 'acc1',
        type: 'history_sync',
        metadata: JSON.stringify({ syncType: 'RECENT', ...counters })
      }))
    );
  });

  it('without legacy keys, a history sync counts only inserted', async () => {
    const report = await statusReport(ctx(), 'acc1');
    expect(report.syncs).toEqual([{ sync_type: 'RECENT', events: 3, inserted: 5 }]);
  });

  it('legacy keys count only when inserted is missing', async () => {
    const report = await statusReport(ctx(), 'acc1', { legacyCounterKeys: ['legacy_count'] });
    expect(report.syncs).toEqual([{ sync_type: 'RECENT', events: 3, inserted: 8 }]);
  });
});
