import {
  enqueue,
  ingestEvent,
  LineWebhookError,
  markLineWebhookVerified,
  QUEUE_NAMES,
  resolveLineWebhookConnection,
} from '@relay/core';
import { resolve } from '@relay/adapters';

/**
 * Per-connection LINE webhook.
 *
 * The path carries Relay's connection id, never the channel secret. The secret
 * is read from the sealed credential, and the signature is verified against the
 * exact raw bytes before anything is parsed or acknowledged.
 */
export async function handleLineWebhook(
  connectionId: string,
  raw: Buffer,
  signature: string | undefined
): Promise<{ status: number; body: unknown }> {
  let connection;
  try {
    connection = await resolveLineWebhookConnection(connectionId);
  } catch (error) {
    if (error instanceof LineWebhookError) {
      return { status: error.status, body: { ok: false } };
    }
    console.error('[line-webhook] connection lookup failed');
    return { status: 500, body: { ok: false } };
  }

  const adapter = resolve('line');
  const headers = new Headers();
  if (signature) headers.set('x-line-signature', signature);

  if (!adapter.webhook.verify(raw, headers, connection.channelSecret)) {
    // The signature is the only proof of the channel secret. Log the fact, never
    // the signature, secret, or body. A mismatch almost always means LINE has a
    // newer Channel secret than the one stored for this connection.
    console.warn(
      `[line-webhook] signature rejected for connection ${connectionId.slice(0, 8)} — stored Channel secret does not match LINE`
    );
    return { status: 403, body: { ok: false } };
  }

  let payload: { destination?: unknown; events?: unknown };
  try {
    payload = JSON.parse(raw.toString('utf8')) as typeof payload;
  } catch {
    return { status: 400, body: { ok: false } };
  }

  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.events)) {
    return { status: 400, body: { ok: false } };
  }

  const destination = typeof payload.destination === 'string' ? payload.destination : '';
  const events = payload.events as unknown[];

  // LINE's console Verify sends a signed request with an empty events array.
  // The valid signature already proves the channel secret; an empty batch has
  // no event to route, so destination does not add safety here.
  if (events.length === 0) {
    try {
      await markLineWebhookVerified(connection.accountId);
      return { status: 200, body: { ok: true } };
    } catch {
      console.error('[line-webhook] verify timestamp write failed');
      return { status: 500, body: { ok: false } };
    }
  }

  if (!destination || destination !== connection.botUserId) {
    console.warn(
      `[line-webhook] destination mismatch for connection ${connectionId.slice(0, 8)}`
    );
    return { status: 403, body: { ok: false } };
  }

  let processed = 0;
  let duplicates = 0;

  try {
    for (const value of events) {
      if (!value || typeof value !== 'object') continue;
      const webhookEventId = (value as Record<string, unknown>)['webhookEventId'];
      if (typeof webhookEventId !== 'string' || !webhookEventId) continue;

      // Store one-event envelopes so the worker parser stays stateless and one
      // webhook_events row maps to exactly one normalized event.
      const envelope = { destination, events: [value] };
      const parsed = adapter.webhook.parse(
        Buffer.from(JSON.stringify(envelope), 'utf8'),
        new Headers()
      );
      if (parsed.length === 0) continue; // unsupported/standby/group/non-text

      const id = `line_${connection.accountId}_${webhookEventId}`;
      const inserted = await ingestEvent({
        id,
        platform: 'line',
        eventName: parsed[0]!.kind,
        payload: envelope,
      });

      if (inserted === 'duplicate') {
        duplicates += 1;
        continue;
      }

      // The row is durable before the queue sees it; the worker sweep recovers
      // a Redis failure, so a 200 response never loses an accepted event.
      await enqueue(QUEUE_NAMES.applyEvent, id);
      processed += 1;
    }

    await markLineWebhookVerified(connection.accountId);
    return { status: 200, body: { ok: true, processed, duplicates } };
  } catch {
    // Do not acknowledge a persistence failure; LINE will redeliver.
    console.error(`[line-webhook] ${connectionId.slice(0, 8)} processing failed`);
    return { status: 500, body: { ok: false } };
  }
}
