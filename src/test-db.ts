/**
 * The database the core's tests run against. Where it lives is up to whoever
 * runs them: the vitest config provides it as `coreTestDb`. The tables have to
 * exist already (the core does not create its own schema).
 */
import { inject } from 'vitest';
import type { Knex } from 'knex';

declare module 'vitest' {
  export interface ProvidedContext {
    coreTestDb: Knex.PgConnectionConfig;
  }
}

export function testDbConnection(): Knex.PgConnectionConfig {
  return inject('coreTestDb');
}
