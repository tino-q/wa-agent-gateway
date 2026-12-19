/**
 * Migration `001_initial`: the four core tables in their current shape.
 *
 * Every table and index is qualified with the target schema (and the trigram
 * operator class with `trigramSchema`), and nothing here changes `search_path`.
 * Apart from built-ins, the one name resolved through the session's `search_path` is the
 * text-search configuration (`'<name>'::regconfig`). It is inlined as a literal
 * because a generated column cannot take a bound parameter: callers must
 * validate it first (`validateSearchConfig` in `../migrate.ts` accepts only a
 * plain identifier that names a configuration visible in `pg_ts_config`).
 */
import type { Knex } from 'knex';

export interface InitialParams {
  schema: string;
  searchConfig: string;
  /** Schema where `pg_trgm` is installed, or `null` to use btree indexes instead. */
  trigramSchema: string | null;
}

export const CORE_TABLES = ['wa_chats', 'wa_events', 'wa_messages', 'wa_outbox'] as const;

export const MEDIA_STATUSES = ['pending', 'downloaded', 'failed_permanent', 'failed_retryable'] as const;

export const OUTBOX_STATES = ['pending', 'sending', 'sent', 'uncertain', 'expired', 'cancelled', 'failed'] as const;

const quoted = (values: readonly string[]): string => values.map(v => `'${v}'`).join(', ');

export function searchExpression(searchConfig: string): string {
  return `to_tsvector('${searchConfig}'::regconfig,
      coalesce(body, '') || ' ' ||
      coalesce(translate(filename, '._-', '   '), '') || ' ' ||
      coalesce(transcription_a ->> 'text', '') || ' ' ||
      coalesce(transcription_b ->> 'text', ''))`;
}

export async function upInitial(db: Knex, { schema, searchConfig, trigramSchema }: InitialParams): Promise<void> {
  const run = (sql: string, bindings: string[] = [schema]) => db.raw(sql, bindings);

  await run(`
    create table ??.wa_chats (
      slug text not null,
      jid text not null,
      name text,
      phone text,
      lid text,
      is_group boolean not null default false,
      last_message_at timestamptz,
      created_at timestamptz not null default current_timestamp,
      constraint wa_chats_pkey primary key (slug, jid)
    )`);
  await run('create index wa_chats_slug_lid_idx on ??.wa_chats (slug, lid)');
  for (const column of ['name', 'phone']) {
    const index = `idx_wa_chats_${column}_trgm`;
    if (trigramSchema) {
      await run('create index ?? on ??.wa_chats using gin (?? ??)', [
        index,
        schema,
        column,
        `${trigramSchema}.gin_trgm_ops`
      ]);
    } else {
      await run('create index ?? on ??.wa_chats (??)', [index, schema, column]);
    }
  }

  await run(`
    create table ??.wa_messages (
      slug text not null,
      chat_jid text not null,
      id text not null,
      from_me boolean not null,
      sender_jid text,
      sender_name text,
      ts timestamptz not null,
      type text not null,
      body text,
      media_path text,
      mime text,
      filename text,
      size bigint,
      media_status text,
      media_attempts integer not null default 0,
      media_next_try_at timestamptz,
      media_error text,
      edited_at timestamptz,
      edits text,
      revoked_at timestamptz,
      raw jsonb not null,
      audio bytea,
      transcription_a jsonb,
      transcription_a_attempts integer not null default 0,
      transcription_a_error text,
      transcription_a_next_try_at timestamptz,
      transcription_b jsonb,
      transcription_b_attempts integer not null default 0,
      transcription_b_error text,
      transcription_b_next_try_at timestamptz,
      transcription_lease_until timestamptz,
      created_at timestamptz not null default current_timestamp,
      search tsvector generated always as (${searchExpression(searchConfig)}) stored,
      constraint wa_messages_pkey primary key (slug, chat_jid, id, from_me),
      constraint wa_messages_media_status_check
        check (media_status is null or media_status in (${quoted(MEDIA_STATUSES)})),
      constraint wa_messages_transcription_text_check check (
        (transcription_a is null or btrim(transcription_a ->> 'text') <> '') and
        (transcription_b is null or btrim(transcription_b ->> 'text') <> '')
      )
    )`);
  await run('create index idx_wa_messages_chat_ts on ??.wa_messages (slug, chat_jid, ts)');
  await run('create index idx_wa_messages_id on ??.wa_messages (slug, id)');
  await run('create index idx_wa_messages_search on ??.wa_messages using gin (search)');
  await run(`
    create index idx_wa_messages_media_queue on ??.wa_messages (slug, media_next_try_at)
      where media_status in ('pending', 'failed_retryable')`);
  await run(`
    create index idx_wa_messages_transcription_queue on ??.wa_messages (slug, ts desc)
      where audio is not null and (transcription_a is null or transcription_b is null)`);

  await run(`
    create table ??.wa_events (
      id bigserial,
      slug text not null,
      type text not null,
      chat_jid text,
      metadata jsonb,
      created_at timestamptz not null default current_timestamp,
      constraint wa_events_pkey primary key (id)
    )`);
  await run('create index idx_wa_events_slug_type on ??.wa_events (slug, type, created_at)');

  await run(`
    create table ??.wa_outbox (
      slug text not null,
      request_id text not null,
      message_id text not null,
      chat_jid text not null,
      body text not null,
      media_path text,
      mime text,
      filename text,
      state text not null default 'pending',
      error text,
      created_at timestamptz not null,
      expires_at timestamptz not null,
      not_before timestamptz not null default current_timestamp,
      started_at timestamptz,
      sent_at timestamptz,
      constraint wa_outbox_pkey primary key (slug, request_id),
      constraint wa_outbox_slug_message_id_unique unique (slug, message_id),
      constraint wa_outbox_state_check check (state in (${quoted(OUTBOX_STATES)}))
    )`);
  await run(`create index wa_outbox_pending on ??.wa_outbox (slug, created_at) where state = 'pending'`);
}

export async function downInitial(db: Knex, schema: string): Promise<void> {
  for (const name of [...CORE_TABLES].reverse()) {
    await db.raw('drop table if exists ??.??', [schema, name]);
  }
}
