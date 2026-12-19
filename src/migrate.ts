/**
 * Database migrations for the core tables.
 *
 * Runs knex's migrator with an in-memory migration source and its own tracking
 * table (`wa_gateway_migrations` plus its lock table) inside the package
 * schema, so the migrations of the application that embeds the package never
 * see it. `baseline: true` adopts an existing database whose core tables
 * already have the expected shape: it records `001_initial` as applied
 * without running it, and refuses (writing nothing) if the shape differs.
 */
import type { Knex } from 'knex';
import { coreDb } from './db.ts';
import { compareShapes, type SchemaExtras } from './schema/compare.ts';
import { expectedShape } from './schema/expected.ts';
import { CORE_TABLES, downInitial, upInitial, type InitialParams } from './schema/initial.ts';
import { listTables, readShape } from './schema/shape.ts';

export const MIGRATIONS_TABLE = 'wa_gateway_migrations';
export const MIGRATIONS_LOCK_TABLE = `${MIGRATIONS_TABLE}_lock`;
export const SETTINGS_TABLE = 'wa_settings';
export const DEFAULT_SEARCH_CONFIG = 'simple';

const MIGRATION_NAMES = ['001_initial'] as const;
const SCHEMA_VERSION = String(MIGRATION_NAMES.length);
const PACKAGE_TABLES: readonly string[] = [MIGRATIONS_TABLE, MIGRATIONS_LOCK_TABLE, SETTINGS_TABLE];
const CONFIG_NAME = /^[a-z_][a-z0-9_]*$/;

export interface MigrateOptions {
  /** Schema that holds the core tables. Created if it does not exist (unless `baseline`). */
  schema: string;
  search?: {
    /** Text-search configuration for `wa_messages.search` (a name from `pg_ts_config`). Default `simple`. */
    config: string;
  };
  /** Adopt an existing database: record `001_initial` without running it, only if the live schema matches. */
  baseline?: boolean;
}

export interface MigrateResult {
  schema: string;
  /** Migrations executed by this call. */
  applied: string[];
  /** Migrations recorded as applied without running them (`baseline`). */
  baselined: string[];
  searchConfig: string;
  trigram: {
    /** `false` means the name and phone indexes on `wa_chats` are btree instead of trigram. */
    enabled: boolean;
    /** Schema where `pg_trgm` is installed, when enabled. */
    schema: string | null;
  };
  /** What the live schema has beyond the expected shape. Only set when `baseline` compared the schema. */
  extras: SchemaExtras | null;
}

export class MigrationError extends Error {
  constructor(
    message: string,
    readonly differences: readonly string[] = []
  ) {
    super(message);
    this.name = 'MigrationError';
  }
}

interface Settings {
  search_config?: string;
  trigram?: string;
  trigram_schema?: string;
  schema_version?: string;
}

async function rows<T>(db: Knex, sql: string, bindings: readonly Knex.RawBinding[] = []): Promise<T[]> {
  return ((await db.raw(sql, bindings)) as { rows: T[] }).rows;
}

async function schemaExists(db: Knex, schema: string): Promise<boolean> {
  return (await rows(db, 'select 1 from pg_namespace where nspname = ?', [schema])).length > 0;
}

async function trigramSchema(db: Knex): Promise<string | null> {
  const [found] = await rows<{ schema: string }>(
    db,
    `select n.nspname as schema
       from pg_extension e
       join pg_namespace n on n.oid = e.extnamespace
      where e.extname = 'pg_trgm'`
  );
  return found?.schema ?? null;
}

async function availableSearchConfigs(db: Knex): Promise<string[]> {
  const found = await rows<{ name: string }>(
    db,
    'select cfgname as name from pg_ts_config where pg_ts_config_is_visible(oid) order by cfgname'
  );
  return found.map(r => r.name);
}

async function validateSearchConfig(db: Knex, config: string): Promise<void> {
  const available = await availableSearchConfigs(db);
  if (!CONFIG_NAME.test(config) || !available.includes(config)) {
    throw new MigrationError(
      `unknown text-search configuration ${JSON.stringify(config)}; available: ${available.join(', ')}`
    );
  }
}

async function readSettings(db: Knex, schema: string, tables: readonly string[]): Promise<Settings | null> {
  if (!tables.includes(SETTINGS_TABLE)) {
    return null;
  }
  const found = await db.withSchema(schema).table(SETTINGS_TABLE).select<{ key: string; value: string }[]>('key', 'value');
  return Object.fromEntries(found.map(r => [r.key, r.value])) as Settings;
}

async function appliedMigrations(db: Knex, schema: string, tables: readonly string[]): Promise<string[]> {
  if (!tables.includes(MIGRATIONS_TABLE)) {
    return [];
  }
  const found = await db.withSchema(schema).table(MIGRATIONS_TABLE).select<{ name: string }[]>('name');
  return found.map(r => r.name);
}

async function writeSettings(db: Knex, params: InitialParams): Promise<void> {
  await db.transaction(async trx => {
    await trx.raw(
      `create table if not exists ??.?? (
         key text primary key,
         value text not null,
         updated_at timestamptz not null default current_timestamp
       )`,
      [params.schema, SETTINGS_TABLE]
    );
    const settings = trx.withSchema(params.schema).table(SETTINGS_TABLE);
    const facts = [
      { key: 'search_config', value: params.searchConfig },
      { key: 'trigram', value: params.trigramSchema ? 'on' : 'off' },
      ...(params.trigramSchema ? [{ key: 'trigram_schema', value: params.trigramSchema }] : [])
    ];
    await settings.clone().insert(facts).onConflict('key').ignore();
    await trx.raw(
      `insert into ??.?? as s (key, value) values ('schema_version', ?)
         on conflict (key) do update set value = excluded.value, updated_at = current_timestamp
         where s.value <> excluded.value`,
      [params.schema, SETTINGS_TABLE, SCHEMA_VERSION]
    );
  });
}

function migrationSource(params: InitialParams, mode: 'run' | 'record'): Knex.MigrationSource<string> {
  const migrations: Record<(typeof MIGRATION_NAMES)[number], Knex.Migration> = {
    '001_initial': {
      up: trx => (mode === 'run' ? upInitial(trx, params) : Promise.resolve()),
      down: trx => downInitial(trx, params.schema)
    }
  };
  return {
    getMigrations: async () => [...MIGRATION_NAMES],
    getMigrationName: name => name,
    getMigration: async name => migrations[name as (typeof MIGRATION_NAMES)[number]]
  };
}

async function runMigrator(db: Knex, params: InitialParams, mode: 'run' | 'record'): Promise<string[]> {
  const [, log] = (await db.migrate.latest({
    migrationSource: migrationSource(params, mode),
    tableName: MIGRATIONS_TABLE,
    schemaName: params.schema
  })) as [number, string[]];
  return log;
}

async function adopt(db: Knex, params: InitialParams, tables: readonly string[]): Promise<SchemaExtras> {
  const present = CORE_TABLES.filter(t => tables.includes(t));
  if (present.length === 0) {
    throw new MigrationError(
      `baseline found none of the core tables (${CORE_TABLES.join(', ')}) in schema "${params.schema}"; ` +
        'run migrate without baseline to create them'
    );
  }
  const live = await readShape(db, params.schema, CORE_TABLES);
  const qualifiers = [params.schema, ...(params.trigramSchema ? [params.trigramSchema] : [])];
  const { differences, extras } = compareShapes(expectedShape(params), live, qualifiers);
  if (differences.length > 0) {
    throw new MigrationError(
      `baseline refused: schema "${params.schema}" does not match 001_initial ` +
        `(search config "${params.searchConfig}", trigram ${params.trigramSchema ? `in "${params.trigramSchema}"` : 'off'}); ` +
        `nothing was written\n  - ${differences.join('\n  - ')}`,
      differences
    );
  }
  const owned = new Set<string>([...CORE_TABLES, ...PACKAGE_TABLES]);
  return { tables: tables.filter(t => !owned.has(t)), ...extras };
}

/** Columns of the package's own tables, with their types as `format_type` names them (no modifier). */
const PACKAGE_COLUMNS: Record<string, Record<string, string>> = {
  [MIGRATIONS_TABLE]: {
    id: 'integer',
    name: 'character varying',
    batch: 'integer',
    migration_time: 'timestamp with time zone'
  },
  [MIGRATIONS_LOCK_TABLE]: { index: 'integer', is_locked: 'integer' },
  [SETTINGS_TABLE]: { key: 'text', value: 'text', updated_at: 'timestamp with time zone' }
};

/** The sequences knex creates with its tracking tables (`increments`). */
const TRACKING_SEQUENCES: Record<string, string> = {
  [MIGRATIONS_TABLE]: `${MIGRATIONS_TABLE}_id_seq`,
  [MIGRATIONS_LOCK_TABLE]: `${MIGRATIONS_LOCK_TABLE}_index_seq`
};

const SEQUENCE_DEFAULT = /^nextval\('(?:[^']*\.)?([^'.]+)'::regclass\)$/;

/** The indexes and sequences `001_initial` creates with each core table. */
function initialDependents(schema: string): { name: string; table: string; what: 'index' | 'sequence' }[] {
  // Their names depend on neither the search configuration nor pg_trgm.
  const shape = expectedShape({ schema, searchConfig: DEFAULT_SEARCH_CONFIG, trigramSchema: null });
  return Object.entries(shape).flatMap(([table, { columns, indexes }]) => [
    ...indexes.map(({ name }) => ({ name, table, what: 'index' as const })),
    ...columns.flatMap(column => {
      const sequence = SEQUENCE_DEFAULT.exec(column.default ?? '')?.[1];
      return sequence === undefined ? [] : [{ name: sequence, table, what: 'sequence' as const }];
    })
  ]);
}

/**
 * Refuses, before anything is written, a schema where a name the migration
 * would create is taken by something the package did not create:
 * - a table name taken by a view or another kind of relation, a type, or a
 *   package table without exactly the columns, of the same types (and, for
 *   `wa_settings`, the primary key), the package creates. Core tables that are ordinary or partitioned
 *   tables are left to the checks that follow (untracked tables, `baseline`);
 * - the name of an index or sequence of `001_initial` taken by any relation
 *   (or, for a sequence, a type) while its core table does not exist yet, so
 *   that `001_initial` would have to create it;
 * - the name of a sequence knex creates with a tracking table that does not
 *   exist yet, taken by a type.
 */
async function assertOwnNames(db: Knex, schema: string): Promise<void> {
  const tables = [...CORE_TABLES, ...PACKAGE_TABLES];
  const dependents = initialDependents(schema);
  const names = [...tables, ...dependents.map(d => d.name)];
  const found = await rows<{ name: string; kind: string; columns: string[]; pkey: string | null }>(
    db,
    `select c.relname as name, c.relkind as kind,
            array(select a.attname || ' ' || format_type(a.atttypid, null) from pg_attribute a
                   where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
            (select pg_get_constraintdef(con.oid) from pg_constraint con
              where con.conrelid = c.oid and con.contype = 'p') as pkey
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ? and c.relname in (${names.map(() => '?').join(', ')})`,
    [schema, ...names]
  );
  const isTable = (kind: string): boolean => kind === 'r' || kind === 'p';
  const tableProblems = found
    .filter(({ name }) => tables.includes(name))
    .flatMap(({ name, kind, columns, pkey }) => {
      if (!isTable(kind)) {
        return [`"${name}" is not a table (pg_class.relkind "${kind}")`];
      }
      const expected = PACKAGE_COLUMNS[name];
      if (expected !== undefined) {
        // Exactly these: a column more (say, NOT NULL) would break the package's inserts.
        const wanted = Object.entries(expected).map(([column, type]) => `${column} ${type}`);
        const missing = wanted.filter(column => !columns.includes(column));
        const extra = columns.filter(column => !wanted.includes(column));
        const issues = [
          ...(missing.length > 0 ? [`lacks the column(s) ${missing.join(', ')}`] : []),
          ...(extra.length > 0 ? [`has column(s) the package does not create: ${extra.join(', ')}`] : [])
        ];
        if (issues.length > 0) {
          return [`table "${name}" ${issues.join('; ')}`];
        }
      }
      if (name === SETTINGS_TABLE && pkey !== 'PRIMARY KEY (key)') {
        return [`table "${name}" does not have its primary key on (key)`];
      }
      return [];
    });
  const present = new Set(found.filter(({ name, kind }) => tables.includes(name) && isTable(kind)).map(r => r.name));
  const pending = dependents.filter(d => !present.has(d.table));
  const dependentProblems = pending.flatMap(({ name, table, what }) => {
    const taken = found.find(r => r.name === name);
    return taken === undefined
      ? []
      : [`"${name}" is taken (pg_class.relkind "${taken.kind}"); 001_initial creates it as ${what === 'index' ? 'an index' : 'a sequence'} of ${table}`];
  });
  // A type (enum, domain, range...) lives only in pg_type, yet still takes the
  // name of a table or a sequence (both have a row type). Every relation has a
  // row type there too (typrelid <> 0): those are the relations above.
  const typed = [
    ...tables,
    ...pending.filter(d => d.what === 'sequence').map(d => d.name),
    ...Object.entries(TRACKING_SEQUENCES)
      .filter(([table]) => !present.has(table))
      .map(([, sequence]) => sequence)
  ];
  const types = await rows<{ name: string; kind: string }>(
    db,
    `select t.typname as name, t.typtype as kind
       from pg_type t
       join pg_namespace n on n.oid = t.typnamespace
      where n.nspname = ? and t.typrelid = 0 and t.typname in (${typed.map(() => '?').join(', ')})`,
    [schema, ...typed]
  );
  const problems = [
    ...tableProblems,
    ...dependentProblems,
    ...types.map(
      ({ name, kind }) =>
        `"${name}" is a type, not a ${tables.includes(name) ? 'table' : 'sequence'} (pg_type.typtype "${kind}")`
    )
  ];
  if (problems.length > 0) {
    throw new MigrationError(
      `schema "${schema}" has objects named like the package's tables, indexes or sequences that the package ` +
        `did not create; nothing was changed\n  - ${problems.join('\n  - ')}`,
      problems
    );
  }
}

/** Creates or upgrades the core tables in `options.schema`. Idempotent. */
export async function migrate(db: Knex, options: MigrateOptions): Promise<MigrateResult> {
  const { schema } = coreDb(db, options.schema);
  const requested = options.search?.config;
  if (requested !== undefined) {
    await validateSearchConfig(db, requested);
  }

  const exists = await schemaExists(db, schema);
  if (exists) {
    await assertOwnNames(db, schema);
  }
  const tables = exists ? await listTables(db, schema) : [];
  const settings = await readSettings(db, schema, tables);
  const applied = await appliedMigrations(db, schema, tables);

  if (requested !== undefined && settings?.search_config !== undefined && settings.search_config !== requested) {
    throw new MigrationError(
      `schema "${schema}" was migrated with text-search configuration "${settings.search_config}", ` +
        `not "${requested}"; changing it is not supported by migrate()`
    );
  }
  const searchConfig = requested ?? settings?.search_config ?? DEFAULT_SEARCH_CONFIG;
  if (requested === undefined) {
    await validateSearchConfig(db, searchConfig);
  }
  const recordedTrigram = settings?.trigram === undefined ? undefined : (settings.trigram_schema ?? null);
  const params: InitialParams = {
    schema,
    searchConfig,
    trigramSchema: recordedTrigram === undefined ? await trigramSchema(db) : recordedTrigram
  };
  const result = (fields: Partial<MigrateResult>): MigrateResult => ({
    schema,
    applied: [],
    baselined: [],
    searchConfig,
    trigram: { enabled: params.trigramSchema !== null, schema: params.trigramSchema },
    extras: null,
    ...fields
  });

  const missingCore = CORE_TABLES.filter(t => !tables.includes(t));
  if (applied.includes('001_initial') && missingCore.length > 0) {
    throw new MigrationError(
      `schema "${schema}" has 001_initial recorded in ${MIGRATIONS_TABLE}, but the core table(s) ` +
        `${missingCore.join(', ')} are missing; nothing was changed`
    );
  }

  const pending = MIGRATION_NAMES.filter(name => !applied.includes(name));
  if (pending.length === 0) {
    await writeSettings(db, params);
    return result({});
  }

  if (options.baseline && !applied.includes('001_initial')) {
    const extras = await adopt(db, params, tables);
    const baselined = await runMigrator(db, params, 'record');
    await writeSettings(db, params);
    return result({ baselined, extras });
  }

  const untracked = CORE_TABLES.filter(t => tables.includes(t));
  if (!applied.includes('001_initial') && untracked.length > 0) {
    throw new MigrationError(
      `schema "${schema}" already has core tables (${untracked.join(', ')}) that are not tracked in ` +
        `${MIGRATIONS_TABLE}; to adopt them, use baseline (migrate --baseline, or migrate() with { baseline: true })`
    );
  }
  if (!exists) {
    await db.raw('create schema if not exists ??', [schema]);
  }
  const ran = await runMigrator(db, params, 'run');
  await writeSettings(db, params);
  return result({ applied: ran });
}
