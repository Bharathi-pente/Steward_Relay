import { createHash } from 'node:crypto';
import {
  config,
  enqueue,
  ingestEvent,
  markWhatsAppWebhook,
  QUEUE_NAMES,
  quarantineWhatsAppEvent,
  resolveWhatsAppWebhookAccount,
} from '@relay/core';
import { resolve } from '@relay/adapters';

/**
 * WhatsApp Business Cloud API webhook.
 *
 * The generic ingress handler deduped an entire envelope by its first event.
 * Meta batches multiple entries, changes, messages and statuses, so this
 * handler verifies the raw body once and then records every event under its own
 * durable key before acknowledging.
 */

interface Entry {
  id?: unknown;
  changes?: Array<{
    field?: unknown;
    value?: Record<string, unknown> & {
      metadata?: { phone_number_id?: unknown };
      contacts?: unknown[];
      messages?: Array<Record<string, unknown>>;
      statuses?: Array<Record<string, unknown>>;
    };
  }>;
}

interface Envelope {
  object?: unknown;
  entry?: Entry[];
}

function eventEnvelope(
  object: unknown,
  wabaId: string,
  value: Record<string, unknown>
): Record<string, unknown> {
  return {
    object: typeof object === 'string' ? object : 'whatsapp_business_account',
    entry: [
      {
        id: wabaId,
        changes: [
          {
            field: 'messages',
            value,
          },
        ],
      },
    ],
  };
}

export async function handleWhatsAppWebhook(
  raw: Buffer,
  signature: string | undefined
): Promise<{ status: number; body: unknown }> {
  const secret = config.WHATSAPP_APP_SECRET;
  if (!secret) return { status: 403, body: { error: 'WhatsApp webhook is not configured' } };

  const adapter = resolve('whatsapp');
  const headers = new Headers();
  if (signature) headers.set('x-hub-signature-256', signature);
  if (!adapter.webhook.verify(raw, headers, secret)) {
    console.warn('[whatsapp-webhook] signature rejected');
    return { status: 403, body: { error: 'invalid signature' } };
  }

  let envelope: Envelope;
  try {
    envelope = JSON.parse(raw.toString('utf8')) as Envelope;
  } catch {
    return { status: 400, body: { error: 'invalid JSON body' } };
  }

  if (
    !envelope ||
    typeof envelope !== 'object' ||
    envelope.object !== 'whatsapp_business_account' ||
    !Array.isArray(envelope.entry)
  ) {
    return { status: 400, body: { error: 'invalid WhatsApp envelope' } };
  }

  let inserted = 0;
  let duplicates = 0;
  let quarantined = 0;
  const rawHash = createHash('sha256').update(raw).digest('hex').slice(0, 20);

  try {
    for (const entry of envelope.entry) {
      const wabaId = typeof entry.id === 'string' ? entry.id : '';
      for (const change of entry.changes ?? []) {
        const value = change.value;
        if (!value || typeof value !== 'object') continue;

        const field = typeof change.field === 'string' ? change.field : 'messages';
        // Template-status/account events are acknowledged and ignored in this
        // release; template sync is an explicit action.
        if (field !== 'messages') continue;

        const phoneNumberId = String(value.metadata?.phone_number_id ?? '');
        if (!phoneNumberId || !wabaId) continue;

        const account = await resolveWhatsAppWebhookAccount(phoneNumberId, wabaId);
        if (!account) {
          await quarantineWhatsAppEvent({
            eventKey: `wa_q_${rawHash}_${wabaId}_${phoneNumberId}`,
            wabaId,
            phoneNumberId,
            reason: 'unknown_account',
          });
          quarantined += 1;
          continue;
        }

        const baseValue = { ...value, messaging_product: 'whatsapp' };

        for (const message of value.messages ?? []) {
          if (!message || typeof message !== 'object') continue;
          const messageId = typeof message.id === 'string' ? message.id : '';
          if (!messageId) continue;

          const id = `wa:${phoneNumberId}:msg:${messageId}`;
          const payload = eventEnvelope(envelope.object, wabaId, {
            ...baseValue,
            messages: [message],
            statuses: [],
          });
          const result = await ingestEvent({
            id,
            platform: 'whatsapp',
            eventName: 'message.received',
            payload,
          });
          if (result === 'duplicate') {
            duplicates += 1;
            continue;
          }
          await enqueue(QUEUE_NAMES.applyEvent, id);
          inserted += 1;
        }

        for (const status of value.statuses ?? []) {
          if (!status || typeof status !== 'object') continue;
          const messageId = typeof status.id === 'string' ? status.id : '';
          const statusName = typeof status.status === 'string' ? status.status : '';
          if (!messageId || !statusName) continue;

          const timestamp = String(status.timestamp ?? '');
          const id = `wa:${phoneNumberId}:status:${messageId}:${statusName}:${timestamp}`;
          const payload = eventEnvelope(envelope.object, wabaId, {
            ...baseValue,
            messages: [],
            statuses: [status],
          });
          const result = await ingestEvent({
            id,
            platform: 'whatsapp',
            eventName: 'message.status_changed',
            payload,
          });
          if (result === 'duplicate') {
            duplicates += 1;
            continue;
          }
          await enqueue(QUEUE_NAMES.applyEvent, id);
          inserted += 1;
        }

        await markWhatsAppWebhook(account.accountId);
      }
    }
  } catch (error) {
    // Never acknowledge a persistence failure: Meta will redeliver.
    console.error('[whatsapp-webhook] persistence failed');
    return { status: 500, body: { error: 'failed to record event' } };
  }

  return { status: 200, body: { received: true, inserted, duplicates, quarantined } };
}
