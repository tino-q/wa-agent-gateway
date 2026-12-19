/**
 * Compares a live schema against the expected one. Anything missing or
 * different is a difference; anything extra (columns, constraints or indexes
 * an existing deployment added to the core tables) is reported but allowed.
 */
import { normalizeShape, type ColumnShape, type NamedDefinition, type SchemaShape } from './shape.ts';

export interface TableItem {
  table: string;
  name: string;
}

export interface SchemaExtras {
  /** Tables in the schema that are neither core tables nor owned by this package. */
  tables: string[];
  columns: TableItem[];
  constraints: TableItem[];
  indexes: TableItem[];
}

export interface ShapeComparison {
  differences: string[];
  extras: Omit<SchemaExtras, 'tables'>;
}

const COLUMN_FIELDS = ['type', 'not_null', 'default', 'generated'] as const;

function show(value: unknown): string {
  return value === null ? '(none)' : String(value);
}

function compareColumns(table: string, expected: ColumnShape[], actual: ColumnShape[], out: ShapeComparison): void {
  const live = new Map(actual.map(c => [c.name, c]));
  for (const column of expected) {
    const found = live.get(column.name);
    if (!found) {
      out.differences.push(`missing column ${table}.${column.name}`);
      continue;
    }
    for (const field of COLUMN_FIELDS) {
      if (found[field] !== column[field]) {
        out.differences.push(
          `column ${table}.${column.name}: ${field} differs\n    expected: ${show(column[field])}\n    actual:   ${show(found[field])}`
        );
      }
    }
  }
  const known = new Set(expected.map(c => c.name));
  out.extras.columns.push(...actual.filter(c => !known.has(c.name)).map(c => ({ table, name: c.name })));
}

function compareNamed(
  kind: 'constraint' | 'index',
  table: string,
  expected: NamedDefinition[],
  actual: NamedDefinition[],
  extras: TableItem[],
  differences: string[]
): void {
  const live = new Map(actual.map(item => [item.name, item.definition]));
  for (const { name, definition } of expected) {
    const found = live.get(name);
    if (found === undefined) {
      differences.push(`missing ${kind} ${table}.${name}\n    expected: ${definition}`);
    } else if (found !== definition) {
      differences.push(`${kind} ${table}.${name} differs\n    expected: ${definition}\n    actual:   ${found}`);
    }
  }
  const known = new Set(expected.map(item => item.name));
  extras.push(...actual.filter(item => !known.has(item.name)).map(item => ({ table, name: item.name })));
}

/** `qualifiers` are the schemas whose `name.` prefix is stripped from both sides before comparing. */
export function compareShapes(
  expectedShape: SchemaShape,
  actualShape: SchemaShape,
  qualifiers: readonly string[]
): ShapeComparison {
  const expected = normalizeShape(expectedShape, qualifiers);
  const actual = normalizeShape(actualShape, qualifiers);
  const out: ShapeComparison = { differences: [], extras: { columns: [], constraints: [], indexes: [] } };
  for (const [table, shape] of Object.entries(expected)) {
    const live = actual[table];
    if (!live) {
      out.differences.push(`missing table ${table}`);
      continue;
    }
    compareColumns(table, shape.columns, live.columns, out);
    compareNamed('constraint', table, shape.constraints, live.constraints, out.extras.constraints, out.differences);
    compareNamed('index', table, shape.indexes, live.indexes, out.extras.indexes, out.differences);
  }
  return out;
}
