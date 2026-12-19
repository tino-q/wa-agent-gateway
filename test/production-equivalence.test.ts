/**
 * `001_initial` must produce exactly the core tables of an existing deployment
 * that reached its current shape through a long history of migrations.
 *
 * `fixtures/expected-ddl.json` is that deployment's schema snapshot, taken
 * from the catalog in the same normalized form as `src/schema/shape.ts`
 * (columns with `format_type` and `pg_get_expr`, `pg_get_constraintdef`,
 * `pg_get_indexdef`, ordered by name; no data, no comments). To regenerate
 * it, snapshot the four core tables of such a deployment and sanitize it:
 *   1. drop every column, constraint and index the deployment added on its
 *      own (`migrate(db, { schema, baseline: true })` lists them as extras);
 *   2. replace the schema name in index definitions with `{{schema}}` and the
 *      text-search configuration in the `search` column with
 *      `{{search_config}}`.
 * The snapshot was taken with `pg_trgm` visible on the `search_path`, so its
 * operator classes are unqualified; the comparison strips qualifiers anyway.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { migrate } from '../src/migrate.ts';
import { normalizeShape, type SchemaShape } from '../src/schema/shape.ts';
import { connect, liveShape, schemaPool, trigramSchema } from './helpers.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'expected-ddl.json');

let db: Knex;
const schemas = schemaPool(() => db);

beforeAll(() => {
  db = connect();
});

afterAll(async () => {
  await schemas.dropAll();
  await db.destroy();
});

function renderFixture(schema: string, searchConfig: string): SchemaShape {
  const text = readFileSync(FIXTURE, 'utf8')
    .replaceAll('{{schema}}', schema)
    .replaceAll('{{search_config}}', searchConfig);
  return (JSON.parse(text) as { tables: SchemaShape }).tables;
}

const sortedByName = (shape: SchemaShape): SchemaShape => {
  const byName = <T extends { name: string }>(a: T, b: T): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return Object.fromEntries(
    Object.entries(shape).map(([table, t]) => [
      table,
      { columns: [...t.columns].sort(byName), constraints: [...t.constraints].sort(byName), indexes: [...t.indexes].sort(byName) }
    ])
  );
};

it.each(['simple', 'english'])('001_initial matches the production snapshot (search config %s)', async searchConfig => {
  const schema = schemas.next();
  const trgm = await trigramSchema(db);
  await migrate(db, { schema, search: { config: searchConfig } });

  const expected = sortedByName(normalizeShape(renderFixture(schema, searchConfig), [schema, trgm!]));
  expect(await liveShape(db, schema)).toEqual(expected);
});
