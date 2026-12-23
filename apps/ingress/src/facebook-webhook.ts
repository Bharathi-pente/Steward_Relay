import { createHash } from 'node:crypto';
import {
  enqueue,
  ingestEvent,
  QUEUE_NAMES,
  recordFacebookWebhookQuarantine,
  resolveFacebookWebhookAccount,
  verifyFacebookWebhookSignature,
} from '@relay/core';

interface FacebookMessagingItem {
  sender?: { id?: unknown };
  recipient?: { id?: unknown };
  timestamp?: unknown;
  message?: { mid?: unknown; is_echo?: unknown };
  delivery?: { mids?: unknown[] };
  read?: { watermark?: unknown };
  postback?: { title?: unknown; payload?: unknown };
}

interface FacebookEntry {
  id?: unknown;
  time?: unknown;
  messaging?: FacebookMessagingItem[];
  changes?: unknown[];
}

interface FacebookEnvelope {
  object?: unknown;
  entry?: FacebookEntry[];
}

/** Meta's GET verification handshake for the Facebook webhook endpoint. */
export function verifyFacebookChallenge(
  query: Record<string, unknown>,
  expectedToken: string | undefined
): { ok: boolean; challenge?: string } {
  const mode = query['hub.mode'];
  const token = query['hub.verify_token'];
  const challenge = query['hub.challenge'];
  if (
    mode === 'subscribe' &&
    typeof expectedToken === 'string' &&
    expectedToken.length > 0 &&
    typeof token === 'string' &&
    typeof challenge === 'string' &&
    challenge.length > 0 &&
    token === expectedToken
  ) {
    return { ok: true, challenge };
  }
  return { ok: false };
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/**
 * Signed Facebook Page webhook ingestion.
 *
 * Messenger events are stored individually with stable dedupe keys and
 * enqueued for the worker, which normalizes them through the Facebook adapter
 * into Inbox conversations/messages. Feed/comment changes are acknowledged but
 * not processed yet (comments are a later phase).
 */
export async function handleFacebookWebhook(
  raw: Buffer,
  signature: string | undefined
): Promise<{ status: number; body: unknown }> {
  if (!(await verifyFacebookWebhookSignature(raw, signature))) {
    console.warn('[facebook-webhook] signature rejected');
    return { status: 403, body: { error: 'invalid signature' } };
  }

  let envelope: FacebookEnvelope;
  try {
    envelope = JSON.parse(raw.toString('utf8')) as FacebookEnvelope;
  } catch {
    return { status: 400, body: { error: 'invalid JSON body' } };
  }
  if (!envelope || envelope.object !== 'page' || !Array.isArray(envelope.entry)) {
    return { status: 400, body: { error: 'invalid Facebook webhook envelope' } };
  }

  let inserted = 0;
  let duplicates = 0;
  let quarantined = 0;
  const rawHash = shortHash(raw.toString('utf8'));

  try {
    for (const entry of envelope.entry) {
      const pageId = entry?.id !== undefined && entry?.id !== null ? String(entry.id) : '';
      if (!pageId) continue;

      const account = await resolveFacebookWebhookAccount(pageId);
      if (!account) {
        await recordFacebookWebhookQuarantine({
          eventKey: `fb_q:${rawHash}:${pageId}`,
          pageId,
          reason: 'unknown_or_inactive_page',
        }).catch(() => undefined);
        quarantined += 1;
        continue;
      }

      const messaging = Array.isArray(entry.messaging) ? entry.messaging : [];

      for (const item of messaging) {
        if (!item || typeof item !== 'object') continue;
        const timestamp = String(item.timestamp ?? entry.time ?? '');
        const ids: Array<{ id: string; eventName: string }> = [];

        if (item.message) {
          const mid = item.message.mid !== undefined ? String(item.message.mid) : '';
          if (!mid) continue;
          ids.push({
            id: `fb:${pageId}:msg:${mid}`,
            eventName: item.message.is_echo ? 'message.sent' : 'message.received',
          });
        } else if (item.postback) {
          const sender = item.sender?.id !== undefined ? String(item.sender.id) : 'unknown';
          const fingerprint = shortHash(
            `${pageId}:${sender}:${timestamp}:${String(item.postback.payload ?? '')}`
          );
          ids.push({
            id: `fb:${pageId}:postback:${fingerprint}`,
            eventName: 'message.received',
          });
        } else if (Array.isArray(item.delivery?.mids)) {
          for (const rawMid of item.delivery.mids) {
            const mid = String(rawMid ?? '');
            if (!mid) continue;
            ids.push({
              id: `fb:${pageId}:delivery:${mid}`,
              eventName: 'message.status_changed',
            });
          }
        } else if (item.read) {
          // Read watermarks do not name a message id in Messenger; ignore rather
          // than fabricate a provider message ref.
          continue;
        } else {
          continue;
        }

        for (const { id, eventName } of ids) {
          const payload = {
            object: 'page',
            entry: [{ id: pageId, time: entry.time, messaging: [item] }],
            _facebookWebhookHash: rawHash,
          };
          const result = await ingestEvent({
            id,
            platform: 'facebook',
            eventName,
            payload,
          });
          if (result === 'duplicate') {
            duplicates += 1;
            continue;
          }
          await enqueue(QUEUE_NAMES.applyEvent, id);
          inserted += 1;
        }
      }

      // Feed changes: only comment add/edit/remove events are normalized for now.
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const rawChange of changes) {
        if (!rawChange || typeof rawChange !== 'object') continue;
        const change = rawChange as {
          field?: unknown;
          value?: Record<string, unknown>;
        };
        if (change.field !== 'feed' || !change.value) continue;
        const value = change.value;
        if (value.item !== 'comment') continue;

        const commentId = value.comment_id !== undefined ? String(value.comment_id) : '';
        const postId = value.post_id !== undefined ? String(value.post_id) : '';
        if (!commentId || !postId) continue;
        const verb = typeof value.verb === 'string' ? value.verb : 'add';
        const from =
          value.from && typeof value.from === 'object'
            ? (value.from as { id?: unknown; name?: unknown })
            : undefined;
        const parsedTimestamp = (raw: unknown, fallbackMs: number): string => {
          if (typeof raw === 'number' && Number.isFinite(raw)) {
            return new Date(raw > 1_000_000_000_000 ? raw : raw * 1000).toISOString();
          }
          if (typeof raw === 'string' && raw.trim()) {
            if (/^\d+$/.test(raw.trim())) {
              const numeric = Number(raw);
              return new Date(numeric > 1_000_000_000_000 ? numeric : numeric * 1000).toISOString();
            }
            const parsed = new Date(raw);
            if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
          }
          return new Date(fallbackMs).toISOString();
        };
        const eventKey = `fb:${pageId}:comment:${commentId}:${verb}:${shortHash(
          JSON.stringify(value)
        )}`;
        const eventTimeMs =
          Number(entry.time) > 0
            ? Number(entry.time) > 1_000_000_000_000
              ? Number(entry.time)
              : Number(entry.time) * 1000
            : Date.now();
        const authorIdRaw = from?.id ?? value.sender_id;
        const authorNameRaw = from?.name ?? value.sender_name;

        const payload = {
          object: 'page',
          entry: [{ id: pageId, time: entry.time, changes: [change] }],
          facebookComment: {
            eventKey,
            pageId,
            postId,
            commentId,
            parentId: value.parent_id !== undefined ? String(value.parent_id) : null,
            verb,
            message: typeof value.message === 'string' ? value.message : null,
            authorId: authorIdRaw !== undefined && authorIdRaw !== null ? String(authorIdRaw) : null,
            authorName:
              authorNameRaw !== undefined && authorNameRaw !== null ? String(authorNameRaw) : null,
            createdTime: parsedTimestamp(value.created_time, eventTimeMs),
            updatedTime: value.updated_time !== undefined
              ? parsedTimestamp(value.updated_time, eventTimeMs)
              : null,
            eventTime: new Date(eventTimeMs).toISOString(),
          },
        };

        const result = await ingestEvent({
          id: eventKey,
          platform: 'facebook',
          eventName: 'facebook.comment',
          payload,
        });
        if (result === 'duplicate') {
          duplicates += 1;
          continue;
        }
        await enqueue(QUEUE_NAMES.applyEvent, eventKey);
        inserted += 1;
      }
    }
  } catch (error) {
    console.error('[facebook-webhook] persistence failed:', (error as Error).message);
    return { status: 500, body: { error: 'failed to record event' } };
  }

  return {
    status: 200,
    body: { received: true, inserted, duplicates, quarantined },
  };
}
