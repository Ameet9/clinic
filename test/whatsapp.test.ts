import { describe, expect, it } from 'vitest';
import { parseWebhook } from '../src/whatsapp/parse.js';
import { toCloudApiPayload } from '../src/whatsapp/sender.js';
import { sign, verifySignature } from '../src/whatsapp/signature.js';
import { webhookBody } from './helpers.js';

describe('signature', () => {
  it('accepts the right signature and rejects others', () => {
    const raw = Buffer.from('{"a":1}');
    expect(verifySignature(raw, sign(raw, 'secret'), 'secret')).toBe(true);
    expect(verifySignature(raw, sign(raw, 'other'), 'secret')).toBe(false);
    expect(verifySignature(raw, undefined, 'secret')).toBe(false);
    expect(verifySignature(raw, 'sha256=abc', 'secret')).toBe(false);
  });
});

describe('parseWebhook', () => {
  it('reads text, button, list and template-button replies', () => {
    expect(parseWebhook(webhookBody({ text: 'hello' })).messages[0]).toMatchObject({
      type: 'text',
      text: 'hello',
      phoneNumberId: '1111111111',
      profileName: 'Test Patient',
    });
    expect(parseWebhook(webhookBody({ buttonId: 'menu:book' })).messages[0]?.replyId).toBe('menu:book');
    expect(parseWebhook(webhookBody({ listId: 'slot:1' })).messages[0]?.replyId).toBe('slot:1');
    expect(parseWebhook(webhookBody({ templatePayload: 'confirm:5' })).messages[0]?.replyId).toBe('confirm:5');
  });

  it('reads delivery statuses and ignores other objects', () => {
    const body = {
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.1', status: 'read' }] } }] }],
    };
    expect(parseWebhook(body).statuses).toEqual([{ waMessageId: 'wamid.1', status: 'read' }]);
    expect(parseWebhook({ object: 'page' }).messages).toEqual([]);
  });
});

describe('toCloudApiPayload', () => {
  it('builds reply buttons within WhatsApp limits', () => {
    const p = toCloudApiPayload('91999', {
      kind: 'buttons',
      body: 'Pick',
      buttons: [{ id: 'a', title: 'A title that is far too long for a button' }],
    }) as any;
    expect(p.interactive.type).toBe('button');
    expect(p.interactive.action.buttons[0].reply.title.length).toBeLessThanOrEqual(20);
  });

  it('builds list messages and templates with quick-reply payloads', () => {
    const list = toCloudApiPayload('91999', {
      kind: 'list',
      body: 'b',
      buttonLabel: 'Choose time',
      rows: [{ id: 'r1', title: '10:00 AM' }],
    }) as any;
    expect(list.interactive.action.sections[0].rows[0]).toEqual({ id: 'r1', title: '10:00 AM' });

    const t = toCloudApiPayload('91999', {
      kind: 'template',
      name: 'appointment_reminder',
      language: 'en',
      bodyParams: ['Rahul'],
      quickReplyPayloads: ['confirm:1', 'cancel:1'],
      preview: '',
    }) as any;
    expect(t.template.name).toBe('appointment_reminder');
    expect(t.template.components).toHaveLength(3);
    expect(t.template.components[2]).toMatchObject({
      sub_type: 'quick_reply',
      index: '1',
      parameters: [{ payload: 'cancel:1' }],
    });
  });
});
