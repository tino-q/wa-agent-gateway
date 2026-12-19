/**
 * Prepares the test database once: `pg_trgm` in `public` (created once, never
 * dropped) and the package's tables in `public`, where the core's own tests
 * expect them (`migrate(db, { schema: 'public' })`, idempotent). Tests run
 * against a disposable Postgres: see scripts/pg-ephemeral.sh or docker-compose.yml.
 */
import './no-default-server.ts';
import knex from 'knex';
import { migrate } from '../src/migrate.ts';
import { TEST_DATABASE } from './helpers.ts';

export default async function setup(): Promise<void> {
  const db = knex({ client: 'pg', connection: TEST_DATABASE, pool: { min: 0, max: 1 } });
  try {
    await db.raw('select 1');
    await db.raw('create extension if not exists pg_trgm with schema public');
    await migrate(db, { schema: 'public' });
  } catch (error) {
    throw new Error(`cannot prepare the test database at TEST_DATABASE_URL: ${(error as Error).message}`);
  } finally {
    await db.destroy();
  }
}
