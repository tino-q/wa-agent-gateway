/**
 * The shape `001_initial` produces, written in the normalized form Postgres
 * returns from its catalog (see `./shape.ts`). It is produced for the given
 * parameters (schema, text-search configuration, `pg_trgm` schema or none), so
 * no locale is baked in. Used by `baseline` to decide whether an existing
 * database can be adopted, and by the tests as the reference.
 */
import type { ColumnShape, NamedDefinition, SchemaShape, TableShape } from './shape.ts';
import type { InitialParams } from './initial.ts';

const TIMESTAMPTZ = 'timestamp with time zone';

function col(name: string, type: string, notNull = false, defaultValue: string | null = null): ColumnShape {
  return { name, type, not_null: notNull, default: defaultValue, generated: null };
}

function tableShape(columns: ColumnShape[], constraints: NamedDefinition[], indexes: NamedDefinition[]): TableShape {
  const byName = <T extends { name: string }>(a: T, b: T): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { columns: columns.sort(byName), constraints: constraints.sort(byName), indexes: indexes.sort(byName) };
}

const textArray = (values: readonly string[]): string => `ARRAY[${values.map(v => `'${v}'::text`).join(', ')}]`;

export function searchGenerated(searchConfig: string): string {
  return (
    `to_tsvector('${searchConfig}'::regconfig, ((((((COALESCE(body, ''::text) || ' '::text) || ` +
    `COALESCE(translate(filename, '._-'::text, '   '::text), ''::text)) || ' '::text) || ` +
    `COALESCE((transcription_a ->> 'text'::text), ''::text)) || ' '::text) || ` +
    `COALESCE((transcription_b ->> 'text'::text), ''::text)))`
  );
}

export function expectedShape({ schema, searchConfig, trigramSchema }: InitialParams): SchemaShape {
  const index = (name: string, table: string, rest: string, unique = false): NamedDefinition => ({
    name,
    definition: `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${name} ON ${schema}.${table} USING ${rest}`
  });
  const trigramIndex = (column: string): NamedDefinition =>
    index(
      `idx_wa_chats_${column}_trgm`,
      'wa_chats',
      trigramSchema ? `gin (${column} ${trigramSchema}.gin_trgm_ops)` : `btree (${column})`
    );

  const wa_chats = tableShape(
    [
      col('slug', 'text', true),
      col('jid', 'text', true),
      col('name', 'text'),
      col('phone', 'text'),
      col('lid', 'text'),
      col('is_group', 'boolean', true, 'false'),
      col('last_message_at', TIMESTAMPTZ),
      col('created_at', TIMESTAMPTZ, true, 'CURRENT_TIMESTAMP')
    ],
    [{ name: 'wa_chats_pkey', definition: 'PRIMARY KEY (slug, jid)' }],
    [
      trigramIndex('name'),
      trigramIndex('phone'),
      index('wa_chats_pkey', 'wa_chats', 'btree (slug, jid)', true),
      index('wa_chats_slug_lid_idx', 'wa_chats', 'btree (slug, lid)')
    ]
  );

  const wa_messages = tableShape(
    [
      col('slug', 'text', true),
      col('chat_jid', 'text', true),
      col('id', 'text', true),
      col('from_me', 'boolean', true),
      col('sender_jid', 'text'),
      col('sender_name', 'text'),
      col('ts', TIMESTAMPTZ, true),
      col('type', 'text', true),
      col('body', 'text'),
      col('media_path', 'text'),
      col('mime', 'text'),
      col('filename', 'text'),
      col('size', 'bigint'),
      col('media_status', 'text'),
      col('media_attempts', 'integer', true, '0'),
      col('media_next_try_at', TIMESTAMPTZ),
      col('media_error', 'text'),
      col('edited_at', TIMESTAMPTZ),
      col('edits', 'text'),
      col('revoked_at', TIMESTAMPTZ),
      col('raw', 'jsonb', true),
      col('audio', 'bytea'),
      col('transcription_a', 'jsonb'),
      col('transcription_a_attempts', 'integer', true, '0'),
      col('transcription_a_error', 'text'),
      col('transcription_a_next_try_at', TIMESTAMPTZ),
      col('transcription_b', 'jsonb'),
      col('transcription_b_attempts', 'integer', true, '0'),
      col('transcription_b_error', 'text'),
      col('transcription_b_next_try_at', TIMESTAMPTZ),
      col('transcription_lease_until', TIMESTAMPTZ),
      col('created_at', TIMESTAMPTZ, true, 'CURRENT_TIMESTAMP'),
      { ...col('search', 'tsvector'), generated: searchGenerated(searchConfig) }
    ],
    [
      {
        name: 'wa_messages_media_status_check',
        definition: `CHECK (((media_status IS NULL) OR (media_status = ANY (${textArray([
          'pending',
          'downloaded',
          'failed_permanent',
          'failed_retryable'
        ])}))))`
      },
      { name: 'wa_messages_pkey', definition: 'PRIMARY KEY (slug, chat_jid, id, from_me)' },
      {
        name: 'wa_messages_transcription_text_check',
        definition:
          "CHECK ((((transcription_a IS NULL) OR (btrim((transcription_a ->> 'text'::text)) <> ''::text)) AND " +
          "((transcription_b IS NULL) OR (btrim((transcription_b ->> 'text'::text)) <> ''::text))))"
      }
    ],
    [
      index('idx_wa_messages_chat_ts', 'wa_messages', 'btree (slug, chat_jid, ts)'),
      index('idx_wa_messages_id', 'wa_messages', 'btree (slug, id)'),
      index(
        'idx_wa_messages_media_queue',
        'wa_messages',
        `btree (slug, media_next_try_at) WHERE (media_status = ANY (${textArray(['pending', 'failed_retryable'])}))`
      ),
      index('idx_wa_messages_search', 'wa_messages', 'gin (search)'),
      index(
        'idx_wa_messages_transcription_queue',
        'wa_messages',
        'btree (slug, ts DESC) WHERE ((audio IS NOT NULL) AND ((transcription_a IS NULL) OR (transcription_b IS NULL)))'
      ),
      index('wa_messages_pkey', 'wa_messages', 'btree (slug, chat_jid, id, from_me)', true)
    ]
  );

  const wa_events = tableShape(
    [
      col('id', 'bigint', true, `nextval('${schema}.wa_events_id_seq'::regclass)`),
      col('slug', 'text', true),
      col('type', 'text', true),
      col('chat_jid', 'text'),
      col('metadata', 'jsonb'),
      col('created_at', TIMESTAMPTZ, true, 'CURRENT_TIMESTAMP')
    ],
    [{ name: 'wa_events_pkey', definition: 'PRIMARY KEY (id)' }],
    [
      index('idx_wa_events_slug_type', 'wa_events', 'btree (slug, type, created_at)'),
      index('wa_events_pkey', 'wa_events', 'btree (id)', true)
    ]
  );

  const wa_outbox = tableShape(
    [
      col('slug', 'text', true),
      col('request_id', 'text', true),
      col('message_id', 'text', true),
      col('chat_jid', 'text', true),
      col('body', 'text', true),
      col('media_path', 'text'),
      col('mime', 'text'),
      col('filename', 'text'),
      col('state', 'text', true, "'pending'::text"),
      col('error', 'text'),
      col('created_at', TIMESTAMPTZ, true),
      col('expires_at', TIMESTAMPTZ, true),
      col('not_before', TIMESTAMPTZ, true, 'CURRENT_TIMESTAMP'),
      col('started_at', TIMESTAMPTZ),
      col('sent_at', TIMESTAMPTZ)
    ],
    [
      { name: 'wa_outbox_pkey', definition: 'PRIMARY KEY (slug, request_id)' },
      { name: 'wa_outbox_slug_message_id_unique', definition: 'UNIQUE (slug, message_id)' },
      {
        name: 'wa_outbox_state_check',
        definition: `CHECK ((state = ANY (${textArray([
          'pending',
          'sending',
          'sent',
          'uncertain',
          'expired',
          'cancelled',
          'failed'
        ])})))`
      }
    ],
    [
      index('wa_outbox_pending', 'wa_outbox', "btree (slug, created_at) WHERE (state = 'pending'::text)"),
      index('wa_outbox_pkey', 'wa_outbox', 'btree (slug, request_id)', true),
      index('wa_outbox_slug_message_id_unique', 'wa_outbox', 'btree (slug, message_id)', true)
    ]
  );

  return { wa_chats, wa_events, wa_messages, wa_outbox };
}
