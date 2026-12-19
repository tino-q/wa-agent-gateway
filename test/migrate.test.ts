import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { migrate, MigrationError } from '../src/migrate.ts';
import { table, coreDb } from '../src/db.ts';
import { expectedShape } from '../src/schema/expected.ts';
import { normalizeShape } from '../src/schema/shape.ts';
import { connect, liveShape, schemaPool, settingsOf, tablesIn, trigramSchema, untrack } from './helpers.ts';

let db: Knex;
const schemas = schemaPool(() => db);

beforeAll(() => {
  db = connect();
});

afterAll(async () => {
  await schemas.dropAll();
  await db.destroy();
});

describe('migrate() on an empty schema', () => {
  it('creates the four core tables with the expected shape, using trigram indexes', async () => {
    const schema = schemas.next();
    const trgm = await trigramSchema(db);
    expect(trgm).not.toBeNull();

    const result = await migrate(db, { schema });

    expect(result.applied).toEqual(['001_initial']);
    expect(result.trigram).toEqual({ enabled: true, schema: trgm });
    expect(result.searchConfig).toBe('simple');
    const expected = normalizeShape(expectedShape({ schema, searchConfig: 'simple', trigramSchema: trgm }), [
      schema,
      trgm!
    ]);
    expect(await liveShape(db, schema)).toEqual(expected);
    expect(await settingsOf(db, schema)).toEqual({
      search_config: 'simple',
      trigram: 'on',
      trigram_schema: trgm,
      schema_version: '1'
    });
  });

  it('is a no-op the second time and tracks one migration', async () => {
    const schema = schemas.next();
    await migrate(db, { schema, search: { config: 'english' } });
    const before = { shape: await liveShape(db, schema), settings: await settingsOf(db, schema) };

    const again = await migrate(db, { schema });

    expect(again.applied).toEqual([]);
    expect(again.baselined).toEqual([]);
    expect(again.searchConfig).toBe('english');
    expect(await liveShape(db, schema)).toEqual(before.shape);
    expect(await settingsOf(db, schema)).toEqual(before.settings);
    const tracked = await db.withSchema(schema).table('wa_gateway_migrations').select('name');
    expect(tracked).toEqual([{ name: '001_initial' }]);
  });
});

describe('input validation', () => {
  it('rejects an unknown text-search configuration, listing the available ones, and creates nothing', async () => {
    const schema = schemas.next();
    const error = await migrate(db, { schema, search: { config: 'klingon' } }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MigrationError);
    expect((error as Error).message).toMatch(/unknown text-search configuration "klingon"/);
    expect((error as Error).message).toMatch(/available: .*english.*simple/);
    const { rows } = (await db.raw('select 1 from pg_namespace where nspname = ?', [schema])) as { rows: unknown[] };
    expect(rows).toHaveLength(0);
  });

  it.each(['Public', 'wa-test', '1abc', 'x"; drop schema public; --', ''])('rejects the schema name %j', async name => {
    await expect(migrate(db, { schema: name })).rejects.toThrow(/invalid schema/);
  });

  it('refuses to change the text-search configuration of a migrated schema', async () => {
    const schema = schemas.next();
    await migrate(db, { schema });
    await expect(migrate(db, { schema, search: { config: 'english' } })).rejects.toThrow(
      /migrated with text-search configuration "simple"/
    );
  });
});

describe('existing untracked tables', () => {
  it('makes migrate() without baseline fail with a pointer to baseline, writing nothing', async () => {
    const schema = schemas.next();
    await migrate(db, { schema });
    await untrack(db, schema);
    const before = await tablesIn(db, schema);

    await expect(migrate(db, { schema })).rejects.toThrow(/baseline: true/);
    expect(await tablesIn(db, schema)).toEqual(before);
  });
});

describe('relations and types with our names that are not ours', () => {
  /** Every relation in the schema (tables, views, indexes, sequences), with its kind. */
  async function relations(schema: string): Promise<string[]> {
    const { rows } = (await db.raw(
      `select c.relname || ':' || c.relkind::text as relation from pg_class c
         join pg_namespace n on n.oid = c.relnamespace where n.nspname = ? order by 1`,
      [schema]
    )) as { rows: { relation: string }[] };
    return rows.map(r => r.relation);
  }

  /** Every type in the schema (row and array types of tables included), with its kind. */
  async function types(schema: string): Promise<string[]> {
    const { rows } = (await db.raw(
      `select t.typname || ':' || t.typtype::text as type from pg_type t
         join pg_namespace n on n.oid = t.typnamespace where n.nspname = ? order by 1`,
      [schema]
    )) as { rows: { type: string }[] };
    return rows.map(r => r.type);
  }

  const contents = async (schema: string) => ({ relations: await relations(schema), types: await types(schema) });

  it.each([
    ['a view called wa_chats', 'create view ??.wa_chats as select 1 as slug', /"wa_chats" is not a table/],
    [
      'a wa_settings table of someone else',
      'create table ??.wa_settings (key text, value text)',
      /table "wa_settings" lacks the column\(s\) updated_at/
    ],
    [
      'a wa_settings table without its primary key',
      'create table ??.wa_settings (key text not null, value text not null, updated_at timestamptz)',
      /table "wa_settings" does not have its primary key on \(key\)/
    ],
    // A type is not in pg_class, but it still takes the name the table needs.
    ['an enum called wa_settings', "create type ??.wa_settings as enum ('a')", /"wa_settings" is a type, not a table/],
    ['an enum called wa_chats', "create type ??.wa_chats as enum ('a')", /"wa_chats" is a type, not a table/],
    [
      'a wa_settings table with the right names and other types',
      'create table ??.wa_settings (key int primary key, value int, updated_at int)',
      /table "wa_settings" lacks the column\(s\) key text, value text, updated_at timestamp with time zone/
    ],
    [
      'a wa_gateway_migrations table with another type for name',
      'create table ??.wa_gateway_migrations (id serial primary key, name int, batch int, migration_time timestamptz)',
      /table "wa_gateway_migrations" lacks the column\(s\) name character varying/
    ],
    // Exactly the package's columns: one more, NOT NULL, would break its inserts.
    [
      'a wa_settings table with an extra NOT NULL column',
      'create table ??.wa_settings (key text primary key, value text not null, updated_at timestamptz not null default now(), owner text not null)',
      /table "wa_settings" has column\(s\) the package does not create: owner text/
    ],
    [
      'a wa_gateway_migrations_lock table with another type for is_locked',
      'create table ??.wa_gateway_migrations_lock (index serial primary key, is_locked text)',
      /table "wa_gateway_migrations_lock" lacks the column\(s\) is_locked integer; has column\(s\) the package does not create: is_locked text/
    ],
    [
      'a wa_gateway_migrations table with only an id and a name',
      'create table ??.wa_gateway_migrations (id serial primary key, name varchar(255))',
      /table "wa_gateway_migrations" lacks the column\(s\) batch integer, migration_time timestamp with time zone/
    ],
    // The sequences knex creates with its tracking tables have a row type too.
    [
      'an enum named like the sequence of wa_gateway_migrations',
      "create type ??.wa_gateway_migrations_id_seq as enum ('a')",
      /"wa_gateway_migrations_id_seq" is a type, not a sequence/
    ],
    [
      'an enum named like the sequence of wa_gateway_migrations_lock',
      "create type ??.wa_gateway_migrations_lock_index_seq as enum ('a')",
      /"wa_gateway_migrations_lock_index_seq" is a type, not a sequence/
    ]
  ])('fails on %s without changing anything', async (_case, sql, message) => {
    const schema = schemas.next();
    await db.raw('create schema ??', [schema]);
    await db.raw(sql, [schema]);
    const before = await contents(schema);

    const error = await migrate(db, { schema }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MigrationError);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).toMatch(/nothing was changed/);
    expect(await contents(schema)).toEqual(before);
  });
});

describe('core tables the check leaves to the untracked-tables check', () => {
  it('treats a partitioned table with a core name as a table, not as a foreign relation', async () => {
    const schema = schemas.next();
    await db.raw('create schema ??', [schema]);
    await db.raw('create table ??.wa_chats (slug text) partition by list (slug)', [schema]);

    const error = await migrate(db, { schema }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MigrationError);
    expect((error as Error).message).toMatch(/already has core tables \(wa_chats\) that are not tracked/);
  });
});

describe('index and sequence names of 001_initial taken by something else', () => {
  const ours = ['wa_chats', 'wa_events', 'wa_messages', 'wa_outbox', 'wa_gateway_migrations', 'wa_gateway_migrations_lock', 'wa_settings'];

  it.each([
    ['a table named like an index', 'create table ??.wa_chats_slug_lid_idx (x int)', 'drop table ??.wa_chats_slug_lid_idx', /"wa_chats_slug_lid_idx" is taken \(pg_class.relkind "r"\); 001_initial creates it as an index of wa_chats/],
    ['a sequence named like an index', 'create sequence ??.idx_wa_messages_search', 'drop sequence ??.idx_wa_messages_search', /"idx_wa_messages_search" is taken \(pg_class.relkind "S"\); 001_initial creates it as an index of wa_messages/],
    ['a view named like a primary key', 'create view ??.wa_outbox_pkey as select 1 as x', 'drop view ??.wa_outbox_pkey', /"wa_outbox_pkey" is taken \(pg_class.relkind "v"\); 001_initial creates it as an index of wa_outbox/],
    [
      'an index of another table',
      'create table ??.other (x int); create index wa_outbox_pending on ??.other (x)',
      'drop table ??.other',
      /"wa_outbox_pending" is taken \(pg_class.relkind "i"\); 001_initial creates it as an index of wa_outbox/
    ],
    ['a table named like a sequence', 'create table ??.wa_events_id_seq (x int)', 'drop table ??.wa_events_id_seq', /"wa_events_id_seq" is taken \(pg_class.relkind "r"\); 001_initial creates it as a sequence of wa_events/],
    ['a type named like a sequence', "create type ??.wa_events_id_seq as enum ('a')", 'drop type ??.wa_events_id_seq', /"wa_events_id_seq" is a type, not a sequence/]
  ])('fails on %s before creating anything, and runs once it is gone', async (_case, create, drop, message) => {
    const schema = schemas.next();
    await db.raw('create schema ??', [schema]);
    await db.raw(create.replaceAll('??', `"${schema}"`));

    const error = await migrate(db, { schema }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MigrationError);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).toMatch(/nothing was changed/);
    expect((await tablesIn(db, schema)).filter(name => ours.includes(name))).toEqual([]);

    await db.raw(drop.replaceAll('??', `"${schema}"`));
    expect((await migrate(db, { schema })).applied).toEqual(['001_initial']);
  });
});

describe('isolation between schemas', () => {
  it('migrates two schemas independently, survives dropping one, and leaves public alone', async () => {
    const publicBefore = await tablesIn(db, 'public');
    const [a, b] = [schemas.next(), schemas.next()];
    await migrate(db, { schema: a });
    await migrate(db, { schema: b, search: { config: 'english' } });

    const chat = { slug: 'acc1', jid: '15550100001@s.whatsapp.net', name: 'Alice Example', phone: '15550100001' };
    await table(coreDb(db, a), 'wa_chats').insert(chat);
    await table(coreDb(db, b), 'wa_chats').insert({ ...chat, slug: 'acc2', name: 'Bob Example' });
    await db.raw('drop schema ?? cascade', [a]);

    expect(await table(coreDb(db, b), 'wa_chats').select('slug', 'name')).toEqual([{ slug: 'acc2', name: 'Bob Example' }]);
    expect((await migrate(db, { schema: b })).applied).toEqual([]);
    const publicAfter = await tablesIn(db, 'public');
    expect(publicAfter).toEqual(publicBefore);
  });
});
