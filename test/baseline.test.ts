import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { migrate, MigrationError } from '../src/migrate.ts';
import { connect, schemaPool, tablesIn, untrack } from './helpers.ts';

let db: Knex;
const schemas = schemaPool(() => db);

beforeAll(() => {
  db = connect();
});

afterAll(async () => {
  await schemas.dropAll();
  await db.destroy();
});

/** A schema with the core tables created by 001_initial but not tracked, as an existing deployment would be. */
async function existingDeployment(searchConfig = 'simple'): Promise<string> {
  const schema = schemas.next();
  await migrate(db, { schema, search: { config: searchConfig } });
  await untrack(db, schema);
  return schema;
}

describe('baseline', () => {
  it('adopts a matching schema, records 001_initial, and the next migrate() is a no-op', async () => {
    const schema = await existingDeployment();

    const result = await migrate(db, { schema, baseline: true });

    expect(result.baselined).toEqual(['001_initial']);
    expect(result.applied).toEqual([]);
    expect(result.extras).toEqual({ tables: [], columns: [], constraints: [], indexes: [] });
    expect(await db.withSchema(schema).table('wa_gateway_migrations').select('name')).toEqual([{ name: '001_initial' }]);
    expect(await db.withSchema(schema).table('wa_settings').where({ key: 'search_config' }).first('value')).toEqual({
      value: 'simple'
    });
    const next = await migrate(db, { schema });
    expect(next.applied).toEqual([]);
    expect(next.baselined).toEqual([]);
    expect((await migrate(db, { schema, baseline: true })).baselined).toEqual([]);
    expect(await db.withSchema(schema).table('wa_gateway_migrations').count({ n: '*' })).toEqual([{ n: '1' }]);
  });

  it('tolerates and reports what an existing deployment added', async () => {
    const schema = await existingDeployment();
    await db.raw('alter table ??.wa_outbox add column case_ref text', [schema]);
    await db.raw("alter table ??.wa_outbox add constraint wa_outbox_case_ref_check check (case_ref <> '')", [schema]);
    await db.raw('create index wa_messages_sender_idx on ??.wa_messages (sender_jid)', [schema]);
    await db.raw('create table ??.cases (id text primary key)', [schema]);

    const result = await migrate(db, { schema, baseline: true });

    expect(result.baselined).toEqual(['001_initial']);
    expect(result.extras).toEqual({
      tables: ['cases'],
      columns: [{ table: 'wa_outbox', name: 'case_ref' }],
      constraints: [{ table: 'wa_outbox', name: 'wa_outbox_case_ref_check' }],
      indexes: [{ table: 'wa_messages', name: 'wa_messages_sender_idx' }]
    });
  });

  it.each([
    {
      change: 'a missing index',
      sql: 'drop index ??.idx_wa_messages_id',
      reported: /missing index wa_messages\.idx_wa_messages_id/
    },
    {
      change: 'a column with a different type',
      sql: 'alter table ??.wa_outbox alter column error type varchar(200)',
      reported: /column wa_outbox\.error: type differs[\s\S]*character varying\(200\)/
    },
    {
      change: 'a CHECK with different values',
      sql: `alter table ??.wa_outbox drop constraint wa_outbox_state_check,
              add constraint wa_outbox_state_check check (state in ('pending', 'sending', 'sent'))`,
      reported: /constraint wa_outbox\.wa_outbox_state_check differs/
    },
    {
      change: 'a generated column built with another search config',
      sql: `alter table ??.wa_messages drop column search,
              add column search tsvector generated always as (to_tsvector('english'::regconfig, coalesce(body, ''))) stored`,
      reported: /column wa_messages\.search: generated differs[\s\S]*'english'::regconfig/
    },
    {
      change: 'a missing table',
      sql: 'drop table ??.wa_events',
      reported: /missing table wa_events/
    }
  ])('rejects $change and writes nothing', async ({ sql, reported }) => {
    const schema = await existingDeployment();
    await db.raw(sql, [schema]);
    const before = await tablesIn(db, schema);

    const error = await migrate(db, { schema, baseline: true }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MigrationError);
    expect((error as Error).message).toMatch(/baseline refused/);
    expect((error as Error).message).toMatch(reported);
    expect(await tablesIn(db, schema)).toEqual(before);
  });

  it('rejects a schema built with a different search config than the requested one', async () => {
    const schema = await existingDeployment('english');
    await expect(migrate(db, { schema, baseline: true })).rejects.toThrow(/generated differs/);
    expect((await migrate(db, { schema, baseline: true, search: { config: 'english' } })).baselined).toEqual([
      '001_initial'
    ]);
  });

  it('fails clearly on an empty schema and does not create it', async () => {
    const schema = schemas.next();
    await expect(migrate(db, { schema, baseline: true })).rejects.toThrow(/none of the core tables/);
    expect(await tablesIn(db, schema)).toEqual([]);
    const { rows } = (await db.raw('select 1 from pg_namespace where nspname = ?', [schema])) as { rows: unknown[] };
    expect(rows).toHaveLength(0);
  });
});
