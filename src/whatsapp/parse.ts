import type { InboundMessage } from './types.js';

/* Minimal shapes of the Cloud API webhook payload (object = "whatsapp_business_account"). */
interface WebhookMessage {
  id: string;
  from: string;
  timestamp?: string;
  type: string;
  text?: { body: string };
  interactive?: {
    type: 'button_reply' | 'list_reply' | string;
    button_reply?: { id: string; title: string };
    list_reply?: { id: string; title: string; description?: string };
  };
  // Quick-reply button on a template message.
  button?: { payload: string; text: string };
}

interface WebhookPayload {
  object?: string;
  entry?: Array<{
    changes?: Array<{
      field?: string;
      value?: {
        metadata?: { phone_number_id?: string };
        contacts?: Array<{ wa_id: string; profile?: { name?: string } }>;
        messages?: WebhookMessage[];
        statuses?: Array<{ id: string; status: string; recipient_id?: string; errors?: unknown[] }>;
      };
    }>;
  }>;
}

export interface StatusUpdate {
  waMessageId: string;
  status: string;
}

export function parseWebhook(body: unknown): { messages: InboundMessage[]; statuses: StatusUpdate[] } {
  const payload = body as WebhookPayload;
  const messages: InboundMessage[] = [];
  const statuses: StatusUpdate[] = [];
  if (!payload || payload.object !== 'whatsapp_business_account') return { messages, statuses };

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value) continue;
      const phoneNumberId = value.metadata?.phone_number_id;
      const names = new Map((value.contacts ?? []).map((c) => [c.wa_id, c.profile?.name]));

      for (const m of value.messages ?? []) {
        const msg: InboundMessage = {
          waMessageId: m.id,
          from: m.from,
          profileName: names.get(m.from) ?? undefined,
          phoneNumberId,
          timestamp: m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date(),
          type: m.type,
        };
        if (m.type === 'text' && m.text) msg.text = m.text.body;
        if (m.type === 'interactive' && m.interactive) {
          const reply = m.interactive.button_reply ?? m.interactive.list_reply;
          if (reply) {
            msg.replyId = reply.id;
            msg.replyTitle = reply.title;
          }
        }
        if (m.type === 'button' && m.button) {
          msg.replyId = m.button.payload;
          msg.replyTitle = m.button.text;
        }
        messages.push(msg);
      }
      for (const s of value.statuses ?? []) statuses.push({ waMessageId: s.id, status: s.status });
    }
  }
  return { messages, statuses };
}
