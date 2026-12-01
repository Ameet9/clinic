// Outbound messages the bot can send. They map onto WhatsApp Cloud API message types.

export interface ButtonOption {
  id: string;
  title: string;
}

export interface ListRow {
  id: string;
  title: string;
  description?: string;
}

export type OutboundMessage =
  | { kind: 'text'; body: string }
  | { kind: 'buttons'; body: string; buttons: ButtonOption[] }
  | { kind: 'list'; body: string; buttonLabel: string; rows: ListRow[] }
  | {
      kind: 'template';
      name: string;
      language: string;
      bodyParams: string[];
      /** Payloads for the template's quick-reply buttons, in order. */
      quickReplyPayloads?: string[];
      /** What the patient sees, for the audit log (templates are rendered by WhatsApp). */
      preview: string;
    };

// Normalised inbound message, extracted from the webhook payload.
export interface InboundMessage {
  waMessageId: string;
  from: string; // E.164 digits without '+', as Meta sends them
  profileName?: string;
  phoneNumberId?: string;
  timestamp: Date;
  type: string;
  /** Free text typed by the patient, if any. */
  text?: string;
  /** Id of the button or list row the patient tapped, if any. */
  replyId?: string;
  /** Visible title of the tapped button/row. */
  replyTitle?: string;
}

// Limits from the WhatsApp Cloud API docs.
export const LIMITS = {
  maxButtons: 3,
  buttonTitle: 20,
  maxListRows: 10,
  listRowTitle: 24,
  listRowDescription: 72,
  listButtonLabel: 20,
  body: 1024,
  textBody: 4096,
};
