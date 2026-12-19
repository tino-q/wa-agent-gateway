import { describe, expect, it } from 'vitest';
import { compareShapes } from './compare.ts';
import type { ColumnShape, SchemaShape } from './shape.ts';

const body: ColumnShape = { name: 'body', type: 'text', not_null: true, default: null, generated: null };

const withColumn = (column: ColumnShape): SchemaShape => ({
  wa_outbox: { columns: [column], constraints: [], indexes: [] }
});

describe('compareShapes', () => {
  it('reports a column whose NOT NULL differs', () => {
    const { differences } = compareShapes(withColumn(body), withColumn({ ...body, not_null: false }), []);

    expect(differences).toEqual(['column wa_outbox.body: not_null differs\n    expected: true\n    actual:   false']);
  });
});
