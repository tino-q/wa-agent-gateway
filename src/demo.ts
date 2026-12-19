/**
 * A made-up archive to try the CLI without linking a phone: a few chats with
 * fictional contacts (555 numbers), a group, a PDF, an image, a voice note
 * with both transcriptions, an edit, a deleted message and two sends in the
 * outbox. Every name, number and text here is invented.
 *
 * Idempotent: rows are keyed by fixed ids and inserted with "do nothing" on
 * conflict, and the files are rewritten with the same bytes. Running it twice
 * leaves the same counts.
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { table, type CoreDb } from './db.ts';
import type { MessageRow } from './mapping.ts';
import { mediaRelPath } from './media.ts';
import { insertMessage, markEdited, markRevoked, upsertChat } from './store.ts';

export interface DemoOptions {
  /** Account the demo rows belong to. The CLI's `demo seed` uses `demo`. */
  account: string;
  /** Media root: the demo files are written under it. */
  mediaDir: string;
  /** The demo conversation ends shortly before this instant. */
  now: Date;
}

export interface DemoSummary {
  account: string;
  chats: number;
  messages: number;
  outbox: number;
  files: string[];
}

const ALICE = { jid: '15550100101@s.whatsapp.net', phone: '15550100101', name: 'Alice Example' };
const BOB = { jid: '15550100102@s.whatsapp.net', phone: '15550100102', name: 'Bob Sample' };
const CAROL = { jid: '15550100103@s.whatsapp.net', phone: '15550100103', name: 'Carol Test' };
const GROUP = { jid: '15550100100-1@g.us', name: 'Garden Club' };

/** A one-page PDF with no text at all: only its file name can be searched. */
export function blankPdf(): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>'
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(Buffer.byteLength(body));
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n${'0'.repeat(10)} 65535 f \n`;
  body += offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

function crc32(bytes: Buffer): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return ~crc >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/** A tiny solid-colour PNG. */
export function tinyPng(size = 8): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB, no interlace
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, Buffer.from([0x4a, 0x90, 0xd9]))]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: size }, () => row)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', pixels),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

/** Half a second of silence: 8 kHz, 16-bit, mono PCM. */
export function silentWav(): Buffer {
  const samples = 4000;
  const data = Buffer.alloc(samples * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

interface DemoMessage {
  chat: string;
  id: string;
  /** Minutes before `now`. */
  ago: number;
  fromMe?: boolean;
  sender?: { jid: string; name: string };
  type?: MessageRow['type'];
  body?: string;
  edits?: string;
  file?: { name: string; mime: string; bytes: Buffer };
}

const MESSAGES: DemoMessage[] = [
  { chat: ALICE.jid, id: 'DEMO-A1', ago: 180, sender: ALICE, body: 'Hi! Could you send me the quote for the kitchen job?' },
  { chat: ALICE.jid, id: 'DEMO-A2', ago: 175, fromMe: true, body: 'Sure, sending it now.' },
  {
    chat: ALICE.jid,
    id: 'DEMO-A3',
    ago: 174,
    fromMe: true,
    type: 'document',
    file: { name: 'quote.pdf', mime: 'application/pdf', bytes: blankPdf() }
  },
  { chat: ALICE.jid, id: 'DEMO-A4', ago: 160, sender: ALICE, body: 'Got it, thanks. Is Thursday at 10 ok for the visit?' },
  {
    chat: ALICE.jid,
    id: 'DEMO-A4-EDIT',
    ago: 158,
    sender: ALICE,
    edits: 'DEMO-A4',
    body: 'Got it, thanks. Is Thursday at 11 ok for the visit?'
  },
  { chat: ALICE.jid, id: 'DEMO-A5', ago: 150, fromMe: true, body: 'Thursday at 11 works.' },
  {
    chat: BOB.jid,
    id: 'DEMO-B1',
    ago: 120,
    sender: BOB,
    type: 'image',
    body: 'This is the leak under the sink',
    file: { name: 'sink.png', mime: 'image/png', bytes: tinyPng() }
  },
  {
    chat: BOB.jid,
    id: 'DEMO-B2',
    ago: 118,
    sender: BOB,
    type: 'audio',
    file: { name: 'voice-note.wav', mime: 'audio/wav', bytes: silentWav() }
  },
  { chat: BOB.jid, id: 'DEMO-B3', ago: 117, sender: BOB, body: 'Wrong chat, sorry!' },
  { chat: BOB.jid, id: 'DEMO-B4', ago: 90, fromMe: true, body: "I'll come by tomorrow morning to take a look." },
  { chat: GROUP.jid, id: 'DEMO-G1', ago: 60, sender: CAROL, body: 'Reminder: the garden opens at nine on Saturday.' },
  { chat: GROUP.jid, id: 'DEMO-G2', ago: 55, fromMe: true, body: 'See you there!' }
];

const VOICE_NOTE_TRANSCRIPTIONS = {
  transcription_a: { model: 'demo-model-a', text: 'Hey, the plumber can come on Friday after lunch.', language: 'en' },
  transcription_b: { model: 'demo-model-b', text: 'Hey, the plumber can come on Friday after lunch.', language: 'en' }
};

const minutesBefore = (now: Date, minutes: number): Date => new Date(now.getTime() - minutes * 60_000);

function row(account: string, m: DemoMessage, ts: Date): MessageRow {
  return {
    slug: account,
    chat_jid: m.chat,
    id: m.id,
    from_me: m.fromMe === true,
    sender_jid: m.fromMe ? null : (m.sender?.jid ?? m.chat),
    sender_name: m.fromMe ? null : (m.sender?.name ?? null),
    ts,
    type: m.type ?? 'text',
    body: m.body ?? null,
    mime: m.file?.mime ?? null,
    filename: m.file?.name ?? null,
    size: m.file?.bytes.length ?? null,
    media_status: m.file ? 'downloaded' : null,
    edits: m.edits ?? null,
    raw: JSON.stringify({ demo: true, id: m.id })
  };
}

export async function seedDemo(ctx: CoreDb, options: DemoOptions): Promise<DemoSummary> {
  const { account, mediaDir, now } = options;
  const last = (jid: string) => minutesBefore(now, Math.min(...MESSAGES.filter(m => m.chat === jid).map(m => m.ago)));
  for (const contact of [ALICE, BOB]) {
    await upsertChat(ctx, { slug: account, ...contact, lid: null, is_group: false, last_message_at: last(contact.jid) });
  }
  await upsertChat(ctx, {
    slug: account,
    jid: GROUP.jid,
    name: GROUP.name,
    phone: null,
    lid: null,
    is_group: true,
    last_message_at: last(GROUP.jid)
  });

  const files: string[] = [];
  for (const m of MESSAGES) {
    const ts = minutesBefore(now, m.ago);
    const message = row(account, m, ts);
    if (m.file) {
      const path = mediaRelPath(message);
      await mkdir(dirname(join(mediaDir, path)), { recursive: true, mode: 0o700 });
      await writeFile(join(mediaDir, path), m.file.bytes, { mode: 0o600 });
      files.push(path);
      await insertMessage(ctx, message);
      await table(ctx, 'wa_messages')
        .where({ slug: account, chat_jid: m.chat, id: m.id, from_me: message.from_me })
        .update({ media_path: path });
    } else {
      await insertMessage(ctx, message);
    }
  }

  const key = (chat: string, id: string, fromMe = false) => ({ slug: account, chat_jid: chat, id, from_me: fromMe });
  // The edit is its own row (`DEMO-A4-EDIT`); the original only gets `edited_at`.
  await markEdited(ctx, key(ALICE.jid, 'DEMO-A4'), minutesBefore(now, 158));
  await markRevoked(ctx, key(BOB.jid, 'DEMO-B3'), minutesBefore(now, 116));

  const voiceNote = MESSAGES.find(m => m.id === 'DEMO-B2')!.file!.bytes;
  await table(ctx, 'wa_messages')
    .where(key(BOB.jid, 'DEMO-B2'))
    .whereNull('audio')
    .update({
      audio: voiceNote,
      transcription_a: JSON.stringify(VOICE_NOTE_TRANSCRIPTIONS.transcription_a),
      transcription_b: JSON.stringify(VOICE_NOTE_TRANSCRIPTIONS.transcription_b)
    });

  await seedOutbox(ctx, account, now);

  const [chats, messages, outbox] = await Promise.all(
    ['wa_chats', 'wa_messages', 'wa_outbox'].map(async name => {
      const [found] = (await table(ctx, name).where({ slug: account }).count({ n: '*' })) as { n: string }[];
      return Number(found?.n ?? 0);
    })
  );
  return { account, chats: chats!, messages: messages!, outbox: outbox!, files };
}

/** One send that went out (the last message to Alice) and one that expired. */
async function seedOutbox(ctx: CoreDb, account: string, now: Date): Promise<void> {
  const sentAt = minutesBefore(now, 150);
  const expiredAt = minutesBefore(now, 30);
  const messageId = (requestId: string) =>
    `DEMO${createHash('sha256').update(requestId).digest('hex').slice(0, 16).toUpperCase()}`;
  await table(ctx, 'wa_outbox')
    .insert([
      {
        slug: account,
        request_id: 'demo-sent-0001',
        message_id: 'DEMO-A5',
        chat_jid: ALICE.jid,
        body: 'Thursday at 11 works.',
        state: 'sent',
        created_at: minutesBefore(now, 151),
        not_before: minutesBefore(now, 151),
        expires_at: minutesBefore(now, 150),
        started_at: sentAt,
        sent_at: sentAt
      },
      {
        slug: account,
        request_id: 'demo-expired-0001',
        message_id: messageId('demo-expired-0001'),
        chat_jid: BOB.jid,
        body: 'Are you still free this afternoon?',
        state: 'expired',
        created_at: minutesBefore(now, 31),
        not_before: minutesBefore(now, 31),
        expires_at: expiredAt
      }
    ])
    .onConflict(['slug', 'request_id'])
    .ignore();
}
