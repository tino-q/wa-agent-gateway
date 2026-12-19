/**
 * Cases that need control over `pg_trgm`, in a temporary database created from
 * template0 (so the extension starts absent):
 *   - without it, the name and phone indexes on `wa_chats` fall back to btree
 *     and the fallback is recorded;
 *   - with it in a schema outside the `search_path`, `pg_get_indexdef`
 *     qualifies the operator class, and baseline must still match.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { migrate } from '../src/migrate.ts';
import { expectedShape } from '../src/schema/expected.ts';
import { normalizeShape } from '../src/schema/shape.ts';
import { connect, liveShape, randomName, settingsOf, trigramSchema, untrack, forDatabase } from './helpers.ts';

const database = randomName('wa_test_db');
let admin: Knex;
let db: Knex;

beforeAll(async () => {
  admin = connect();
  await admin.raw('create database ?? template template0', [database]);
  db = connect(forDatabase(database));
});

afterAll(async () => {
  await db?.destroy();
  await admin.raw('drop database if exists ?? with (force)', [database]);
  await admin.destroy();
});

it('falls back to btree indexes and records it', async () => {
  const schema = randomName('wa_test');
  expect(await trigramSchema(db)).toBeNull();

  const result = await migrate(db, { schema });

  expect(result.trigram).toEqual({ enabled: false, schema: null });
  const expected = normalizeShape(expectedShape({ schema, searchConfig: 'simple', trigramSchema: null }), [schema]);
  expect(await liveShape(db, schema)).toEqual(expected);
  expect((await liveShape(db, schema))['wa_chats']!.indexes.find(i => i.name === 'idx_wa_chats_name_trgm')).toEqual({
    name: 'idx_wa_chats_name_trgm',
    definition: 'CREATE INDEX idx_wa_chats_name_trgm ON wa_chats USING btree (name)'
  });
  expect(await settingsOf(db, schema)).toMatchObject({ trigram: 'off' });

  await untrack(db, schema);
  expect((await migrate(db, { schema, baseline: true })).baselined).toEqual(['001_initial']);
  await db.raw('drop schema ?? cascade', [schema]);
});

it('handles pg_trgm installed in a schema outside the search_path', async () => {
  await db.raw('create schema trgm_ext');
  await db.raw('create extension pg_trgm with schema trgm_ext');
  const schema = randomName('wa_test');

  const result = await migrate(db, { schema, search: { config: 'english' } });

  expect(result.trigram).toEqual({ enabled: true, schema: 'trgm_ext' });
  const { rows } = (await db.raw(
    `select pg_get_indexdef(i.oid) as definition from pg_class i join pg_namespace n on n.oid = i.relnamespace
      where n.nspname = ? and i.relname = 'idx_wa_chats_name_trgm'`,
    [schema]
  )) as { rows: { definition: string }[] };
  expect(rows[0]!.definition).toContain('trgm_ext.gin_trgm_ops');
  await untrack(db, schema);
  expect((await migrate(db, { schema, baseline: true, search: { config: 'english' } })).baselined).toEqual([
    '001_initial'
  ]);
  await db.raw('drop schema ?? cascade', [schema]);
});
