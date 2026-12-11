import 'dotenv/config';
import {
  applyEvent,
  applyPostEvent,
  claimDueDeliveries,
  claimDueLegs,
  claimNextEvent,
  closeQueues,
  config,
  db,
  deliverOnce,
  enqueue,
  firstTelegramDestination,
  ingestEvent,
  listPostMedia,
  markApplied,
  QUEUE_NAMES,
  readCredential,
  recordDeadLetter,
  recordFailure,
  recordUsage,
  recomputePostStatus,
  registerHandler,
  resolve,
  startWorkers,
  stopWorkers,
  updateTargetStatus,
  pollTelegramInbound,
} from './relay-deps';
import { sql } from 'drizzle-orm';
import { parseWithAdapter } from './parse';
/**
 * Queue consumers plus the reconciliation sweeps.
 *
 * Two mechanisms on purpose:
 *   - BullMQ gives per-class retry policy and backoff.
 *   - A periodic sweep claims rows nobody enqueued (a Redis wipe, a crash
 *     between insert and enqueue). That is the durability backstop; the queue
 *     is only a pointer.
 */

let stopping = false;
const log = (m: string): void => console.log(`[worker] ${m}`);
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ───────────────────────────── events.apply ─────────────────────────────

registerHandler(QUEUE_NAMES.applyEvent, async (payload, attempt) => {
  const id = String(payload['id'] ?? '');
  if (!id) return;

  const claimed = await claimNextEvent();
  if (!claimed || claimed.id !== id) {
    // Already applied, or claimed by the sweep. Nothing to do.
    return;
  }

  try {
    if (claimed.eventName.startsWith('post.')) {
      await applyPostEvent(claimed.eventName, claimed.payload);
      await markApplied(claimed);
      return;
    }

    const events = parseWithAdapter(claimed.platform, claimed.payload);
    const outcome = await applyEvent(claimed.payload, events);

    if (!outcome.applied) log(`unroutable ${claimed.id}: ${outcome.reason}`);
    await markApplied(claimed);
  } catch (error) {
    const text = msg(error);
    log(`${claimed.id} failed (attempt ${attempt}): ${text}`);

    // A payload we cannot parse will never succeed, however often we retry.
    const poison = error instanceof SyntaxError;
    await recordFailure({ event: claimed, error: text, deadLetter: poison });

    if (poison) {
      await recordDeadLetter({
        kind: 'webhook',
        refId: claimed.id,
        payload: claimed.payload,
        error: text,
        attempts: attempt,
      });
    }
    throw error;
  }
});

// ─────────────────────────── posts.dispatch ────────────────────────────

registerHandler(QUEUE_NAMES.dispatchPost, async (payload) => {
  const legs = await claimDueLegs(5);
  if (legs.length === 0 && payload['postId']) {
    // The sweep got there first; recompute so the status is never stale.
    await recomputePostStatus(String(payload['postId']));
    return;
  }

  // One post can have several legs; resolve its media once.
  const mediaCache = new Map<
    string,
    Array<{ url: string; contentType?: string; bytes: Buffer }>
  >();
  async function mediaForPost(postId: string) {
    const cached = mediaCache.get(postId);
    if (cached) return cached;

    const assets = await listPostMedia(postId);
    const media = assets
      .filter((asset) => asset.bytes.length > 0)
      .map((asset) => ({
        url: asset.publicUrl ?? '',
        contentType: asset.contentType,
        bytes: asset.bytes,
      }));

    mediaCache.set(postId, media);
    return media;
  }

  for (const leg of legs) {
    try {
      const adapter = resolve(leg.platform);

      // A declared publish capability without an implementation must fail the
      // leg, not crash the worker (Telegram is inbox-only today).
      if (!adapter.publish) {
        await updateTargetStatus({
          postId: leg.postId,
          accountId: leg.accountId,
          status: 'failed',
          errorMessage: 'This channel does not support publishing yet.',
        });
        continue;
      }

      const credential = await readCredential(leg.accountId);
      const media = await mediaForPost(leg.postId);

      // Telegram publishes to a chat, not to the bot account. Use the first
      // enabled destination; fail clearly when none is connected.
      let chatId: string | undefined;
      if (leg.platform === 'telegram') {
        const destination = await firstTelegramDestination(leg.accountId);
        if (!destination) {
          await updateTargetStatus({
            postId: leg.postId,
            accountId: leg.accountId,
            status: 'failed',
            errorMessage: 'No Telegram chat connected. Add one in Channels → Telegram.',
          });
          continue;
        }
        chatId = destination;
      }

      const result = await adapter.publish.execute(
        {
          postId: leg.postId,
          accountId: leg.accountId,
          platform: leg.platform as never,
          // The content and audience travel with the leg; an adapter that does
          // not use them simply ignores them.
          content: leg.content ?? undefined,
          options: {
            visibility: leg.visibility ?? undefined,
            accountRef: leg.accountRef,
            chatId,
          },
        },
        media,
        { token: credential.token, accountRef: credential.accountRef }
      );

      await updateTargetStatus({
        postId: leg.postId,
        accountId: leg.accountId,
        status: result.status === 'published' ? 'published' : 'pending',
        platformPostRef: result.platformPostRef,
        platformUrl: result.platformUrl,
        errorMessage: result.error?.message ?? null,
      });

      await recordUsage({
        tenantId: await tenantOf(leg.accountId),
        metric: 'posts_published',
        quantity: 1,
        sourceRef: leg.postId,
      });
    } catch (error) {
      // One leg failing must not stop the others.
      await updateTargetStatus({
        postId: leg.postId,
        accountId: leg.accountId,
        status: 'failed',
        errorMessage: msg(error),
      });
      await recordDeadLetter({
        kind: 'post',
        refId: leg.postId,
        tenantId: await tenantOf(leg.accountId),
        error: msg(error),
        attempts: leg.attempts + 1,
      });
    } finally {
      await recomputePostStatus(leg.postId);
    }
  }
});

// ────────────────────────── fanout.deliver ─────────────────────────────

registerHandler(QUEUE_NAMES.deliverOutbound, async () => {
  for (const delivery of await claimDueDeliveries(5)) {
    // No fabricated body: the event travels with the delivery. A row without a
    // payload is a legacy record, and deliverOnce falls back for it only.
    const result = await deliverOnce(delivery);

    if (!result.ok && delivery.attempts >= 7) {
      await recordDeadLetter({
        kind: 'outbound',
        refId: delivery.eventId,
        error: `delivery failed with status ${result.status}`,
        attempts: delivery.attempts,
      });
    }
  }
});

// ───────────────────────────── housekeeping ────────────────────────────

registerHandler(QUEUE_NAMES.housekeeping, async () => {
  // Prune raw payloads past their 30-day life; ids and apply state stay.
  const pruned = await db.execute(sql`
    UPDATE webhook_events
    SET payload = NULL, payload_pruned_at = now()
    WHERE payload IS NOT NULL
      AND received_at < now() - interval '30 days'
    RETURNING id
  `);
  log(`pruned ${(pruned as unknown as { rows: unknown[] }).rows.length} raw payloads`);
});

async function tenantOf(accountId: string): Promise<string> {
  const result = (await db.execute(sql`
    SELECT tenant_id FROM accounts WHERE id = ${accountId} LIMIT 1
  `)) as unknown as { rows: Array<{ tenant_id: string }> };
  return result.rows[0]?.tenant_id ?? '';
}

/**
 * The durability backstop.
 *
 * BullMQ can lose a job (a Redis wipe, a crash between insert and enqueue).
 * Postgres cannot lose the row. So the sweep re-enqueues anything unapplied,
 * which is what makes the "zero loss" claim honest.
 */
async function sweep(): Promise<void> {
  const result = (await db.execute(sql`
    SELECT id FROM webhook_events
    WHERE applied_at IS NULL
      AND dead_lettered_at IS NULL
      AND claimed_at IS NULL
      AND received_at > now() - interval '1 day'
    ORDER BY received_at
    LIMIT 50
  `)) as unknown as { rows: Array<{ id: string }> };

  for (const row of result.rows) {
    await enqueue(QUEUE_NAMES.applyEvent, row.id);
  }

  const posts = (await db.execute(sql`
    SELECT post_id FROM post_targets WHERE status = 'pending'
    AND (next_attempt_at IS NULL OR next_attempt_at <= now())
    LIMIT 20
  `)) as unknown as { rows: Array<{ post_id: string }> };

  for (const row of posts.rows) {
    await enqueue(QUEUE_NAMES.dispatchPost, row.post_id);
  }

  // Outbound events to consumers. A Redis wipe or a crash between fan-out and
  // enqueue leaves the row pending forever without this.
  const deliveries = (await db.execute(sql`
    SELECT event_id FROM outbound_deliveries
    WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= now())
    ORDER BY created_at
    LIMIT 20
  `)) as unknown as { rows: Array<{ event_id: string }> };

  for (const row of deliveries.rows) {
    await enqueue(QUEUE_NAMES.deliverOutbound, row.event_id);
  }
}

/**
 * Slack inbound fallback.
 *
 * The Events API needs a verified public URL per app; a pull loop works with
 * just `channels:history` and bot membership, exactly like Telegram's
 * `getUpdates` fallback. It reads the connected channel's recent history and
 * feeds non-bot messages into the same ingest → apply pipeline.
 *
 * In-memory cursor per account; a restart re-reads the last page and dedupes on
 * the provider message id, so nothing is applied twice.
 */
const slackCursor = new Map<string, string>();

async function pollSlackInbound(): Promise<{ processed: number }> {
  const result = (await db.execute(sql`
    SELECT id, platform_account_ref FROM accounts
    WHERE platform = 'slack' AND status = 'active'
  `)) as unknown as {
    rows: Array<{ id: string; platform_account_ref: string }>;
  };

  let processed = 0;

  for (const account of result.rows) {
    const [teamId, channelId] = account.platform_account_ref.split(':');
    if (!teamId || !channelId || channelId === 'unselected') continue;

    let credential;
    try {
      credential = await readCredential(account.id);
    } catch {
      continue;
    }

    const params = new URLSearchParams({ channel: channelId, limit: '20' });
    const cursor = slackCursor.get(account.id);
    if (cursor) params.set('oldest', cursor);

    let payload: {
      ok?: boolean;
      messages?: Array<{
        ts?: string;
        text?: string;
        user?: string;
        bot_id?: string;
        subtype?: string;
      }>;
    };
    try {
      const response = await fetch(
        `https://slack.com/api/conversations.history?${params.toString()}`,
        {
          headers: { authorization: `Bearer ${credential.token}` },
          signal: AbortSignal.timeout(15_000),
        }
      );
      payload = (await response.json()) as typeof payload;
    } catch {
      continue;
    }

    if (!payload.ok || !payload.messages?.length) continue;

    // History is newest-first; ingest oldest-first.
    for (const message of [...payload.messages].reverse()) {
      if (!message.ts || !message.text || message.bot_id || message.subtype) continue;

      const eventId = `slack_${teamId}_${channelId}_${message.ts}`;
      const eventPayload = {
        type: 'event_callback',
        event_id: eventId,
        event_time: Number(message.ts.split('.')[0]),
        team_id: teamId,
        event: {
          type: 'message',
          channel: channelId,
          channel_type: 'channel',
          user: message.user,
          text: message.text,
          ts: message.ts,
        },
      };

      try {
        const outcome = await ingestEvent({
          id: eventId,
          platform: 'slack',
          eventName: 'message.received',
          payload: eventPayload,
        });
        if (outcome !== 'duplicate') {
          await enqueue(QUEUE_NAMES.applyEvent, eventId);
          processed += 1;
        }
      } catch (error) {
        log(`slack ingest failed ${eventId}: ${msg(error)}`);
      }
    }

    // Advance the cursor to the newest message seen.
    const newest = payload.messages[0]?.ts;
    if (newest) slackCursor.set(account.id, newest);
  }

  return { processed };
}

/**
 * Discord inbound fallback.
 *
 * Same idea as Slack: Discord has no inbound HTTP webhook for ordinary chat,
 * and a Gateway connection needs privileged intents. With View Channel + Read
 * Message History the bot can read channel messages over REST, so we poll them
 * and feed the same ingest → apply pipeline. This makes the Inbox work without
 * the Gateway worker.
 */
const discordCursor = new Map<string, string>();
const discordEmptyWarned = new Set<string>();

async function pollDiscordInbound(): Promise<{ processed: number }> {
  const result = (await db.execute(sql`
    SELECT id, platform_account_ref FROM accounts
    WHERE platform = 'discord' AND status = 'active'
  `)) as unknown as {
    rows: Array<{ id: string; platform_account_ref: string }>;
  };

  let processed = 0;

  for (const account of result.rows) {
    const [guildId, channelId] = account.platform_account_ref.split(':');
    if (!guildId || !channelId || channelId === 'unselected') continue;

    let credential;
    try {
      credential = await readCredential(account.id);
    } catch {
      continue;
    }

    const params = new URLSearchParams({ limit: '20' });
    const cursor = discordCursor.get(account.id);
    if (cursor) params.set('after', cursor);

    let messages: Array<{
      id?: string;
      content?: string;
      timestamp?: string;
      webhook_id?: string;
      author?: { id?: string; username?: string; bot?: boolean };
    }>;

    try {
      const response = await fetch(
        `https://discord.com/api/v10/channels/${channelId}/messages?${params.toString()}`,
        {
          headers: { authorization: `Bot ${credential.token}` },
          signal: AbortSignal.timeout(15_000),
        }
      );
      if (!response.ok) continue;
      messages = (await response.json()) as typeof messages;
    } catch {
      continue;
    }

    if (!Array.isArray(messages) || messages.length === 0) continue;

    // Discord returns newest-first; ingest oldest-first.
    for (const message of [...messages].reverse()) {
      if (!message.id) continue;
      if (message.author?.bot || message.webhook_id) continue;

      // Human messages arrive with empty content when the bot lacks the
      // Message Content privileged intent. Without this hint the poller just
      // looks like it is ignoring the channel.
      if (!message.content) {
        if (!discordEmptyWarned.has(account.id)) {
          discordEmptyWarned.add(account.id);
          log(
            `discord: empty content from ${message.author?.username ?? 'user'} — enable Message Content Intent in the Developer Portal`
          );
        }
        continue;
      }

      const eventId = `dc_${message.id}`;
      const payload = {
        guildId,
        channelId,
        messageId: message.id,
        authorId: message.author?.id ?? '',
        authorName: message.author?.username ?? '',
        content: message.content,
        createdAt: message.timestamp ?? new Date().toISOString(),
      };

      try {
        const outcome = await ingestEvent({
          id: eventId,
          platform: 'discord',
          eventName: 'message.received',
          payload,
        });
        if (outcome !== 'duplicate') {
          await enqueue(QUEUE_NAMES.applyEvent, eventId);
          processed += 1;
        }
      } catch (error) {
        log(`discord ingest failed ${eventId}: ${msg(error)}`);
      }
    }

    const newest = messages[0]?.id;
    if (newest) discordCursor.set(account.id, newest);
  }

  return { processed };
}

async function main(): Promise<void> {
  log(`started · concurrency ${config.WORKER_CONCURRENCY}`);
  log(`redis ${config.REDIS_URL}`);

  startWorkers();

  const timers = [
    setInterval(() => void sweep().catch((e) => log(`sweep: ${msg(e)}`)), 5_000),
    setInterval(
      () => void enqueue(QUEUE_NAMES.housekeeping, `hk:${Date.now()}`).catch(() => undefined),
      60 * 60 * 1000
    ),
    // Without a public URL Telegram cannot POST to us, so inbound is pulled.
    // Connections with an active webhook are skipped by the drain itself.
    setInterval(
      () =>
        void pollTelegramInbound()
          .then((result) => {
            if (result.processed > 0) {
              log(`telegram inbound: ${result.processed} new message(s)`);
            }
          })
          .catch((e) => log(`telegram poll: ${msg(e)}`)),
      3_000
    ),
    // Slack pull fallback: works with channels:history even when the app's
    // Events API URL is not configured.
    setInterval(
      () =>
        void pollSlackInbound()
          .then((result) => {
            if (result.processed > 0) {
              log(`slack inbound: ${result.processed} new message(s)`);
            }
          })
          .catch((e) => log(`slack poll: ${msg(e)}`)),
      5_000
    ),
    // Discord pull fallback: REST message polling, no Gateway required.
    setInterval(
      () =>
        void pollDiscordInbound()
          .then((result) => {
            if (result.processed > 0) {
              log(`discord inbound: ${result.processed} new message(s)`);
            }
          })
          .catch((e) => log(`discord poll: ${msg(e)}`)),
      5_000
    ),
  ];

  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log('draining');
    timers.forEach(clearInterval);
    await stopWorkers();
    await closeQueues();
    log('stopped');
    process.exit(0);
  };

  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());

  // Run one sweep immediately so a restart recovers instantly.
  await sweep().catch((e) => log(`initial sweep: ${msg(e)}`));
}

void main();
