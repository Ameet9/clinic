import { LIMITS, type OutboundMessage } from './types.js';

export interface SendResult {
  waMessageId: string | null;
}

export interface WhatsAppSender {
  send(to: string, message: OutboundMessage): Promise<SendResult>;
}

const cut = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n - 1) + '…');

/** Builds the Cloud API JSON body for one message. Exported for tests. */
export function toCloudApiPayload(to: string, m: OutboundMessage): Record<string, unknown> {
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to };
  switch (m.kind) {
    case 'text':
      return { ...base, type: 'text', text: { body: cut(m.body, LIMITS.textBody), preview_url: false } };
    case 'buttons':
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'button',
          body: { text: cut(m.body, LIMITS.body) },
          action: {
            buttons: m.buttons.slice(0, LIMITS.maxButtons).map((b) => ({
              type: 'reply',
              reply: { id: b.id, title: cut(b.title, LIMITS.buttonTitle) },
            })),
          },
        },
      };
    case 'list':
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'list',
          body: { text: cut(m.body, LIMITS.body) },
          action: {
            button: cut(m.buttonLabel, LIMITS.listButtonLabel),
            sections: [
              {
                title: cut(m.buttonLabel, 24),
                rows: m.rows.slice(0, LIMITS.maxListRows).map((r) => ({
                  id: r.id,
                  title: cut(r.title, LIMITS.listRowTitle),
                  ...(r.description ? { description: cut(r.description, LIMITS.listRowDescription) } : {}),
                })),
              },
            ],
          },
        },
      };
    case 'template': {
      const components: unknown[] = [];
      if (m.bodyParams.length) {
        components.push({ type: 'body', parameters: m.bodyParams.map((text) => ({ type: 'text', text })) });
      }
      (m.quickReplyPayloads ?? []).forEach((payload, index) => {
        components.push({
          type: 'button',
          sub_type: 'quick_reply',
          index: String(index),
          parameters: [{ type: 'payload', payload }],
        });
      });
      return { ...base, type: 'template', template: { name: m.name, language: { code: m.language }, components } };
    }
  }
}

/** Sends through Meta's WhatsApp Cloud API. */
export class CloudApiSender implements WhatsAppSender {
  constructor(
    private readonly opts: { accessToken: string; phoneNumberId: string; apiVersion: string },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(to: string, message: OutboundMessage): Promise<SendResult> {
    const url = `https://graph.facebook.com/${this.opts.apiVersion}/${this.opts.phoneNumberId}/messages`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.opts.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(toCloudApiPayload(to, message)),
    });
    const json = (await res.json().catch(() => ({}))) as { messages?: Array<{ id: string }>; error?: { message?: string } };
    if (!res.ok) {
      throw new Error(`WhatsApp API ${res.status}: ${json.error?.message ?? 'unknown error'}`);
    }
    return { waMessageId: json.messages?.[0]?.id ?? null };
  }
}

/** Dry-run sender: logs instead of sending. Used when no access token is configured. */
export class LogSender implements WhatsAppSender {
  constructor(private readonly log: (obj: unknown, msg: string) => void) {}

  async send(to: string, message: OutboundMessage): Promise<SendResult> {
    this.log({ to, message }, 'whatsapp dry-run: message not sent');
    return { waMessageId: null };
  }
}

/** Test sender: keeps every message in memory. */
export class MemorySender implements WhatsAppSender {
  sent: Array<{ to: string; message: OutboundMessage }> = [];
  private n = 0;

  async send(to: string, message: OutboundMessage): Promise<SendResult> {
    this.sent.push({ to, message });
    return { waMessageId: `wamid.test.${++this.n}` };
  }

  clear(): void {
    this.sent = [];
  }

  last(): OutboundMessage | undefined {
    return this.sent.at(-1)?.message;
  }
}
