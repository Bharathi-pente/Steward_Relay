import { createHash } from 'node:crypto';
import {
  enqueue,
  ingestEvent,
  QUEUE_NAMES,
  recordInstagramWebhookQuarantine,
  resolveInstagramWebhookAccount,
  verifyInstagramWebhookSignature,
} from '@relay/core';

interface InstagramMessagingItem {
  sender?: { id?: unknown };
  recipient?: { id?: unknown };
  timestamp?: unknown;
  message?: { mid?: unknown; is_echo?: unknown };
  delivery?: { mids?: unknown[] };
  read?: { watermark?: unknown };
  postback?: { title?: unknown; payload?: unknown };
}

interface InstagramEntry {
  id?: unknown;
  time?: unknown;
  messaging?: InstagramMessagingItem[];
  changes?: unknown[];
}

interface InstagramEnvelope {
  object?: unknown;
  entry?: InstagramEntry[];
}

/** Meta's GET verification handshake for the Instagram webhook endpoint. */
export function verifyInstagramChallenge(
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

function parsedTimestamp(raw: unknown, fallbackMs: number): string {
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
}

/**
 * Signed Instagram webhook ingestion.
 *
 * DM events are stored individually with stable dedupe keys and queued for the
 * worker (normalized by the Instagram adapter into Inbox conversations).
 * Comment changes are stored separately as `instagram.comment` events.
 */
export async function handleInstagramWebhook(
  raw: Buffer,
  signature: string | undefined
): Promise<{ status: number; body: unknown }> {
  if (!(await verifyInstagramWebhookSignature(raw, signature))) {
    console.warn('[instagram-webhook] signature rejected');
    return { status: 403, body: { error: 'invalid signature' } };
  }

  let envelope: InstagramEnvelope;
  try {
    envelope = JSON.parse(raw.toString('utf8')) as InstagramEnvelope;
  } catch {
    return { status: 400, body: { error: 'invalid JSON body' } };
  }
  if (!envelope || envelope.object !== 'instagram' || !Array.isArray(envelope.entry)) {
    return { status: 400, body: { error: 'invalid Instagram webhook envelope' } };
  }

  let inserted = 0;
  let duplicates = 0;
  let quarantined = 0;
  const rawHash = shortHash(raw.toString('utf8'));

  try {
    for (const entry of envelope.entry) {
      const igUserId =
        entry?.id !== undefined && entry?.id !== null ? String(entry.id) : '';
      if (!igUserId) continue;

      const account = await resolveInstagramWebhookAccount(igUserId);
      if (!account) {
        await recordInstagramWebhookQuarantine({
          eventKey: `ig_q:${rawHash}:${igUserId}`,
          accountRef: igUserId,
          reason: 'unknown_or_inactive_account',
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
            id: `ig:${igUserId}:msg:${mid}`,
            eventName: item.message.is_echo ? 'message.sent' : 'message.received',
          });
        } else if (item.postback) {
          const sender = item.sender?.id !== undefined ? String(item.sender.id) : 'unknown';
          const fingerprint = shortHash(
            `${igUserId}:${sender}:${timestamp}:${String(item.postback.payload ?? '')}`
          );
          ids.push({
            id: `ig:${igUserId}:postback:${fingerprint}`,
            eventName: 'message.received',
          });
        } else if (Array.isArray(item.delivery?.mids)) {
          for (const rawMid of item.delivery.mids) {
            const mid = String(rawMid ?? '');
            if (!mid) continue;
            ids.push({
              id: `ig:${igUserId}:delivery:${mid}`,
              eventName: 'message.status_changed',
            });
          }
        } else if (item.read) {
          continue;
        } else {
          continue;
        }

        for (const { id, eventName } of ids) {
          const payload = {
            object: 'instagram',
            entry: [{ id: igUserId, time: entry.time, messaging: [item] }],
            _instagramWebhookHash: rawHash,
          };
          const result = await ingestEvent({
            id,
            platform: 'instagram',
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

      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const rawChange of changes) {
        if (!rawChange || typeof rawChange !== 'object') continue;
        const change = rawChange as { field?: unknown; value?: Record<string, unknown> };
        if (change.field !== 'comments' || !change.value) continue;
        const value = change.value;
        const commentId =
          value.id !== undefined
            ? String(value.id)
            : value.comment_id !== undefined
              ? String(value.comment_id)
              : '';
        const media =
          value.media && typeof value.media === 'object'
            ? (value.media as { id?: unknown })
            : undefined;
        const mediaId =
          media?.id !== undefined
            ? String(media.id)
            : value.media_id !== undefined
              ? String(value.media_id)
              : value.post_id !== undefined
                ? String(value.post_id)
                : '';
        if (!commentId || !mediaId) continue;

        const verb =
          typeof value.verb === 'string'
            ? value.verb
            : typeof change.field === 'string' && value.removed
              ? 'remove'
              : 'add';
        const from =
          value.from && typeof value.from === 'object'
            ? (value.from as { id?: unknown; username?: unknown; name?: unknown })
            : undefined;
        const eventKey = `ig:${igUserId}:comment:${commentId}:${verb}:${shortHash(
          JSON.stringify(value)
        )}`;
        const eventTimeMs =
          Number(entry.time) > 0
            ? Number(entry.time) > 1_000_000_000_000
              ? Number(entry.time)
              : Number(entry.time) * 1000
            : Date.now();
        const parent =
          value.parent_id !== undefined
            ? String(value.parent_id)
            : value.parent && typeof value.parent === 'object'
              ? (value.parent as { id?: unknown }).id !== undefined
                ? String((value.parent as { id?: unknown }).id)
                : null
              : null;
        const authorIdRaw = from?.id ?? value.sender_id;
        const authorNameRaw = from?.username ?? from?.name ?? value.sender_username;

        const payload = {
          object: 'instagram',
          entry: [{ id: igUserId, time: entry.time, changes: [change] }],
          instagramComment: {
            eventKey,
            igUserId,
            mediaId,
            commentId,
            parentId: parent,
            verb,
            message:
              typeof value.text === 'string'
                ? value.text
                : typeof value.message === 'string'
                  ? value.message
                  : null,
            authorId:
              authorIdRaw !== undefined && authorIdRaw !== null ? String(authorIdRaw) : null,
            authorUsername:
              authorNameRaw !== undefined && authorNameRaw !== null
                ? String(authorNameRaw)
                : null,
            createdTime: parsedTimestamp(
              value.created_time ?? value.timestamp,
              eventTimeMs
            ),
            updatedTime: value.updated_time
              ? parsedTimestamp(value.updated_time, eventTimeMs)
              : null,
            eventTime: new Date(eventTimeMs).toISOString(),
            permalinkUrl:
              typeof value.permalink === 'string'
                ? value.permalink
                : typeof value.permalink_url === 'string'
                  ? value.permalink_url
                  : null,
          },
        };

        const result = await ingestEvent({
          id: eventKey,
          platform: 'instagram',
          eventName: 'instagram.comment',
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
    console.error('[instagram-webhook] persistence failed:', (error as Error).message);
    return { status: 500, body: { error: 'failed to record event' } };
  }

  return {
    status: 200,
    body: { received: true, inserted, duplicates, quarantined },
  };
}
