import { randomBytes } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { parseDatabaseUrl, type DatabaseConnection } from '../src/env.ts';
import { listTables, normalizeShape, readShape, type SchemaShape } from '../src/schema/shape.ts';
import { CORE_TABLES } from '../src/schema/initial.ts';

/**
 * The database the tests run against. No default on purpose: the tests create
 * extensions, migrate `public` and empty tables, so they must never fall back
 * to whatever Postgres happens to listen on the machine. Read like
 * WA_DATABASE_URL, and refused on port 5432, by TCP or by socket
 * (/run/postgresql/.s.PGSQL.5432): that is where a real server usually
 * listens. A disposable one is on another port (scripts/pg-ephemeral.sh uses
 * 54329, docker-compose.yml and CI publish 55432).
 */
export function disposableDatabase(url: string | undefined): DatabaseConnection {
  if (url === undefined || url.trim() === '') {
    throw new Error(
      'TEST_DATABASE_URL is not set: point it at a disposable Postgres ' +
        '(TEST_DATABASE_URL=$(scripts/pg-ephemeral.sh url) npm test)'
    );
  }
  const connection = parseDatabaseUrl(url, 'TEST_DATABASE_URL');
  if (connection.port === 5432) {
    throw new Error(
      'TEST_DATABASE_URL points at port 5432 (by TCP or by socket), where a real Postgres usually listens; the ' +
        'tests empty tables, so use a disposable server on another port (scripts/pg-ephemeral.sh, or ' +
        'docker-compose.yml on 55432)'
    );
  }
  return connection;
}

/** As given: for the binary's tests, which read it from WA_DATABASE_URL. */
export const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']!;
export const TEST_DATABASE = disposableDatabase(TEST_DATABASE_URL);

export function connect(connection: DatabaseConnection = TEST_DATABASE): Knex {
  return knex({ client: 'pg', connection, pool: { min: 0, max: 4 } });
}

export const randomName = (prefix: string): string => `${prefix}_${randomBytes(6).toString('hex')}`;

/** The same server, another database. */
export function forDatabase(database: string, connection: DatabaseConnection = TEST_DATABASE): DatabaseConnection {
  return { ...connection, database };
}

/** Hands out random `wa_test_<hex>` schemas and drops them all at the end of the file. */
export function schemaPool(db: () => Knex): { next(): string; dropAll(): Promise<void> } {
  const created: string[] = [];
  return {
    next() {
      const schema = randomName('wa_test');
      created.push(schema);
      return schema;
    },
    async dropAll() {
      for (const schema of created) {
        await db().raw('drop schema if exists ?? cascade', [schema]);
      }
    }
  };
}

export async function trigramSchema(db: Knex): Promise<string | null> {
  const { rows } = (await db.raw(
    `select n.nspname as schema from pg_extension e join pg_namespace n on n.oid = e.extnamespace
      where e.extname = 'pg_trgm'`
  )) as { rows: { schema: string }[] };
  return rows[0]?.schema ?? null;
}

/** Live shape of the core tables, with schema and `pg_trgm` qualifiers stripped. */
export async function liveShape(db: Knex, schema: string): Promise<SchemaShape> {
  const trgm = await trigramSchema(db);
  return normalizeShape(await readShape(db, schema, CORE_TABLES), trgm ? [schema, trgm] : [schema]);
}

export async function tablesIn(db: Knex, schema: string): Promise<string[]> {
  return listTables(db, schema);
}

export async function settingsOf(db: Knex, schema: string): Promise<Record<string, string>> {
  const found = await db.withSchema(schema).table('wa_settings').select<{ key: string; value: string }[]>('key', 'value');
  return Object.fromEntries(found.map(r => [r.key, r.value]));
}

/** Leaves the core tables in place but forgets that the package created them. */
export async function untrack(db: Knex, schema: string): Promise<void> {
  for (const name of ['wa_gateway_migrations', 'wa_gateway_migrations_lock', 'wa_settings']) {
    await db.raw('drop table ??.??', [schema, name]);
  }
}
