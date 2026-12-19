/**
 * The core's database: the connection and the schema its tables live in. The
 * schema travels explicitly with every call (no `search_path`, no global state),
 * so the same knex can serve a host with the tables in `public` and another with
 * the tables in a schema of its own.
 */
import type { Knex } from 'knex';

export interface CoreDb {
  db: Knex;
  schema: string;
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/;

/** Validates the schema at the boundary: from then on it is used as an identifier in every query. */
export function coreDb(db: Knex, schema: string): CoreDb {
  if (!SCHEMA_NAME.test(schema)) {
    throw new Error(`invalid schema: ${JSON.stringify(schema)} (must match ${SCHEMA_NAME.source})`);
  }
  return { db, schema };
}

/** A core table, qualified with its schema. */
export function table(ctx: CoreDb, name: string): Knex.QueryBuilder {
  return ctx.db.withSchema(ctx.schema).table(name);
}
