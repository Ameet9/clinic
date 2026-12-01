import { now } from '../clock.js';
import { getPool, type Db } from '../db/pool.js';
import type { Conversation } from '../types.js';
import type { WhatsAppSender } from '../whatsapp/sender.js';
import type { InboundMessage, OutboundMessage } from '../whatsapp/types.js';

export async function getOrCreateConversation(
  clinicId: number,
  waPhone: string,
  profileName?: string,
  db: Db = getPool(),
): Promise<Conversation> {
  const { rows } = await db.query<Conversation>(
    `INSERT INTO conversations (clinic_id, wa_phone, profile_name) VALUES ($1, $2, $3)
     ON CONFLICT (clinic_id, wa_phone)
       DO UPDATE SET profile_name = COALESCE(EXCLUDED.profile_name, conversations.profile_name)
     RETURNING *`,
    [clinicId, waPhone, profileName ?? null],
  );
  return rows[0]!;
}

export async function findConversation(clinicId: number, waPhone: string, db: Db = getPool()): Promise<Conversation | null> {
  const { rows } = await db.query<Conversation>('SELECT * FROM conversations WHERE clinic_id = $1 AND wa_phone = $2', [
    clinicId,
    waPhone,
  ]);
  return rows[0] ?? null;
}

/**
 * Stores an inbound message. Returns false when Meta re-delivered a message we already have,
 * which is how webhook processing stays idempotent.
 */
export async function recordInbound(conv: Conversation, msg: InboundMessage, db: Db = getPool()): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO messages (conversation_id, direction, type, body, payload, wa_message_id, status)
     VALUES ($1, 'in', $2, $3, $4, $5, 'received')
     ON CONFLICT (wa_message_id) DO NOTHING`,
    [conv.id, msg.type, msg.text ?? msg.replyTitle ?? null, msg.replyId ? { replyId: msg.replyId } : null, msg.waMessageId],
  );
  if (!rowCount) return false;
  const at = now();
  await db.query('UPDATE conversations SET last_inbound_at = $2, updated_at = now() WHERE id = $1', [conv.id, at]);
  conv.last_inbound_at = at;
  return true;
}

export async function saveState(
  conv: Conversation,
  state: string,
  context: Record<string, unknown>,
  db: Db = getPool(),
): Promise<void> {
  conv.state = state;
  conv.context = context;
  await db.query('UPDATE conversations SET state = $2, context = $3, updated_at = now() WHERE id = $1', [
    conv.id,
    state,
    context,
  ]);
}

type ConversationFields = Partial<Pick<Conversation, 'consent_at' | 'opted_out_at' | 'handoff_until'>>;
const UPDATABLE = new Set(['consent_at', 'opted_out_at', 'handoff_until']);

export async function updateConversation(conv: Conversation, fields: ConversationFields, db: Db = getPool()): Promise<void> {
  const entries = Object.entries(fields).filter(([k]) => UPDATABLE.has(k));
  if (!entries.length) return;
  const sets = entries.map(([k], i) => k + ' = $' + (i + 2)).join(', ');
  await db.query('UPDATE conversations SET ' + sets + ', updated_at = now() WHERE id = $1', [
    conv.id,
    ...entries.map(([, v]) => v),
  ]);
  Object.assign(conv, fields);
}

/** WhatsApp lets businesses send free-form messages only within 24 hours of the patient's last message. */
export function insideServiceWindow(conv: Pick<Conversation, 'last_inbound_at'>, at: Date = now()): boolean {
  if (!conv.last_inbound_at) return false;
  const marginMs = 15 * 60_000; // stay clear of the edge
  return at.getTime() - new Date(conv.last_inbound_at).getTime() < 24 * 3600_000 - marginMs;
}

export function previewText(m: OutboundMessage): string {
  switch (m.kind) {
    case 'text':
      return m.body;
    case 'buttons':
      return m.body + '\n' + m.buttons.map((b) => '[' + b.title + ']').join(' ');
    case 'list':
      return m.body + '\n' + m.rows.map((r) => '- ' + r.title).join('\n');
    case 'template':
      return m.preview;
  }
}

/** Sends through WhatsApp and records the message in the audit trail. */
export class Messenger {
  constructor(private readonly sender: WhatsAppSender) {}

  async send(conv: Pick<Conversation, 'id' | 'wa_phone'>, message: OutboundMessage, db: Db = getPool()): Promise<void> {
    let waMessageId: string | null = null;
    let status = 'sent';
    let error: unknown = null;
    try {
      ({ waMessageId } = await this.sender.send(conv.wa_phone, message));
    } catch (err) {
      status = 'failed';
      error = err;
    }
    await db.query(
      `INSERT INTO messages (conversation_id, direction, type, body, payload, template_name, wa_message_id, status)
       VALUES ($1, 'out', $2, $3, $4, $5, $6, $7)`,
      [
        conv.id,
        message.kind,
        previewText(message),
        message,
        message.kind === 'template' ? message.name : null,
        waMessageId,
        status,
      ],
    );
    if (error) throw error;
  }
}

export async function updateMessageStatus(waMessageId: string, status: string, db: Db = getPool()): Promise<void> {
  await db.query(`UPDATE messages SET status = $2 WHERE wa_message_id = $1 AND direction = 'out'`, [waMessageId, status]);
}
