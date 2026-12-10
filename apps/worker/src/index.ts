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

  for (const leg of legs) {
    try {
      const adapter = resolve(leg.platform);
      const credential = await readCredential(leg.accountId);

      const result = await adapter.publish!.execute(
        {
          postId: leg.postId,
          accountId: leg.accountId,
          platform: leg.platform as never,
          // The content and audience travel with the leg; an adapter that does
          // not use them simply ignores them.
          content: leg.content ?? undefined,
          options: { visibility: leg.visibility ?? undefined },
        },
        [],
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
