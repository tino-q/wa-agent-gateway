/**
 * Reads the live shape of tables from the catalog, in the normalized form
 * Postgres itself returns (`format_type`, `pg_get_expr`, `pg_get_constraintdef`,
 * `pg_get_indexdef`), and normalizes away the parts that depend on the session
 * `search_path` rather than on the schema itself.
 */
import type { Knex } from 'knex';

export interface ColumnShape {
  name: string;
  type: string;
  not_null: boolean;
  default: string | null;
  generated: string | null;
}

export interface NamedDefinition {
  name: string;
  definition: string;
}

export interface TableShape {
  columns: ColumnShape[];
  constraints: NamedDefinition[];
  indexes: NamedDefinition[];
}

export type SchemaShape = Record<string, TableShape>;

async function rows<T>(db: Knex, sql: string, bindings: readonly Knex.RawBinding[]): Promise<T[]> {
  return ((await db.raw(sql, bindings)) as { rows: T[] }).rows;
}

const byName = <T extends { name: string }>(a: T, b: T): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** Ordinary and partitioned tables in `schema`. */
export async function listTables(db: Knex, schema: string): Promise<string[]> {
  const found = await rows<{ name: string }>(
    db,
    `select c.relname as name
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ? and c.relkind in ('r', 'p')`,
    [schema]
  );
  return found.map(r => r.name).sort();
}

async function tableShape(db: Knex, schema: string, table: string): Promise<TableShape> {
  const columns = await rows<{ name: string; type: string; not_null: boolean; expr: string | null; attgenerated: string }>(
    db,
    `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as not_null,
            pg_get_expr(d.adbin, d.adrelid) as expr, a.attgenerated
       from pg_attribute a
       join pg_class c on c.oid = a.attrelid
       join pg_namespace n on n.oid = c.relnamespace
       left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where n.nspname = ? and c.relname = ? and a.attnum > 0 and not a.attisdropped`,
    [schema, table]
  );
  const constraints = await rows<NamedDefinition>(
    db,
    `select con.conname as name, pg_get_constraintdef(con.oid) as definition
       from pg_constraint con
       join pg_class c on c.oid = con.conrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ? and c.relname = ?`,
    [schema, table]
  );
  const indexes = await rows<NamedDefinition>(
    db,
    `select i.relname as name, pg_get_indexdef(i.oid) as definition
       from pg_index x
       join pg_class i on i.oid = x.indexrelid
       join pg_class c on c.oid = x.indrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ? and c.relname = ?`,
    [schema, table]
  );
  return {
    columns: columns
      .map(({ name, type, not_null, expr, attgenerated }) => ({
        name,
        type,
        not_null,
        default: attgenerated === '' ? expr : null,
        generated: attgenerated === '' ? null : expr
      }))
      .sort(byName),
    constraints: constraints.sort(byName),
    indexes: indexes.sort(byName)
  };
}

/** The shape of each of `tables` that exists in `schema`; missing tables are absent from the result. */
export async function readShape(db: Knex, schema: string, tables: readonly string[]): Promise<SchemaShape> {
  const present = new Set(await listTables(db, schema));
  const shape: SchemaShape = {};
  for (const table of tables) {
    if (present.has(table)) {
      shape[table] = await tableShape(db, schema, table);
    }
  }
  return shape;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Removes the `schema.` qualifier of each given schema from a definition.
 *
 * `pg_get_indexdef` and `pg_get_expr` qualify an operator class, a sequence
 * (`nextval('s.seq'::regclass)`) or a type only when it is not visible through
 * the session `search_path`, so the same index reads `gin_trgm_ops` in one
 * session and `public.gin_trgm_ops` in another. Stripping the qualifiers of
 * the package schema and of the `pg_trgm` schema from both sides makes the
 * comparison independent of the session. Identifiers that need quoting
 * (`"user".`) are handled as well.
 */
export function stripQualifiers(definition: string, schemas: readonly string[]): string {
  return schemas.reduce((text, schema) => {
    const name = escapeRegExp(schema);
    return text.replace(new RegExp(`(?<![\\w$"])(?:"${name}"|${name})\\.(?=[\\w"])`, 'g'), '');
  }, definition);
}

export function normalizeShape(shape: SchemaShape, schemas: readonly string[]): SchemaShape {
  const strip = (text: string | null): string | null => (text === null ? null : stripQualifiers(text, schemas));
  const named = (items: NamedDefinition[]): NamedDefinition[] =>
    items.map(({ name, definition }) => ({ name, definition: stripQualifiers(definition, schemas) }));
  return Object.fromEntries(
    Object.entries(shape).map(([table, { columns, constraints, indexes }]) => [
      table,
      {
        columns: columns.map(c => ({ ...c, default: strip(c.default), generated: strip(c.generated) })),
        constraints: named(constraints),
        indexes: named(indexes)
      }
    ])
  );
}
