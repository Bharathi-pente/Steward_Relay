import 'dotenv/config';
import {
  applyEvent,
  applyFacebookCommentEvent,
  applyInstagramCommentEvent,
  applyPostEvent,
  AuthExpired,
  PlatformLimitation,
  ProviderUnavailable,
  ValidationFailed,
  buildEvent,
  claimDueDeliveries,
  claimDueLegs,
  claimNextEvent,
  claimWhatsAppSendJob,
  completeWhatsAppSendJob,
  failWhatsAppSendJob,
  sweepWhatsAppQueuedJobs,
  whatsappConversationWindow,
  closeQueues,
  config,
  db,
  deliverOnce,
  enqueue,
  fetchFacebookComments,
  fetchThreadsReplies,
  fanOut,
  firstTelegramDestination,
  getBlueskyInboxState,
  getOAuthAppSecret,
  getThreadsPublishState,
  saveThreadsPublishState,
  upsertThreadsReply,
  listThreadsReplyTargets,
  importFacebookComments,
  ingestEvent,
  listPostMedia,
  markApplied,
  markBlueskySyncSuccess,
  QUEUE_NAMES,
  readCredential,
  recordBlueskySyncFailure,
  recordDeadLetter,
  recordFailure,
  recordUsage,
  recomputePostStatus,
  registerHandler,
  signedMediaPublicUrl,
  resolve,
  startWorkers,
  stopWorkers,
  storeCredential,
  toConnectApp,
  updateTargetStatus,
  pollTelegramInbound,
} from './relay-deps';
import { sql } from 'drizzle-orm';
import type { NormalizedEvent, RawConversation, RawMessage } from '@relay/adapters';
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

// ───────────────────── participant profile enrichment ───────────────────

type ParticipantProfile = {
  name?: string;
  handle?: string;
  avatarUrl?: string;
  platformUserRef?: string;
};

const participantProfileCache = new Map<string, ParticipantProfile>();

async function lookupParticipantProfile(input: {
  platform: 'facebook' | 'instagram';
  accountId: string;
  tenantId: string;
  accountRef: string;
  displayName?: string | null;
  participantRef: string;
}): Promise<ParticipantProfile | null> {
  try {
    let credential = await readCredential(input.accountId);
    if (input.platform === 'facebook') {
      // PSID profile lookup uses the Page token with appsecret_proof.
      const app = await getOAuthAppSecret(input.tenantId, 'facebook').catch(() => null);
      if (app) {
        credential = {
          ...credential,
          extra: { ...(credential.extra ?? {}), facebookAppSecret: app.clientSecret },
        };
      }
    }
    const adapter = resolve(input.platform);
    const profile = await adapter.inbox?.lookupParticipant?.(
      {
        id: input.accountId,
        platform: input.platform as never,
        platformAccountRef: input.accountRef,
        displayName: input.displayName ?? undefined,
      },
      credential,
      input.participantRef
    );
    if (!profile) return null;
    const clean: ParticipantProfile = {};
    if (profile.name?.trim()) clean.name = profile.name.trim();
    if (profile.handle?.trim()) clean.handle = profile.handle.trim();
    if (profile.avatarUrl?.trim()) clean.avatarUrl = profile.avatarUrl.trim();
    if (profile.platformUserRef?.trim()) clean.platformUserRef = profile.platformUserRef.trim();
    return Object.keys(clean).length > 0 ? clean : null;
  } catch {
    return null;
  }
}

async function participantProfileFor(input: {
  platform: 'facebook' | 'instagram';
  accountId: string;
  tenantId: string;
  accountRef: string;
  displayName?: string | null;
  participantRef: string;
}): Promise<ParticipantProfile | null> {
  const key = `${input.platform}:${input.accountId}:${input.participantRef}`;
  const cached = participantProfileCache.get(key);
  if (cached) return cached;
  const profile = await lookupParticipantProfile(input);
  if (
    profile &&
    (profile.name || (profile.handle && profile.handle !== input.participantRef))
  ) {
    participantProfileCache.set(key, profile);
  }
  return profile;
}

/**
 * Resolve Messenger/Instagram sender names before the conversation is written.
 * Without this, webhook PSIDs/IGSIDs only contain an opaque numeric reference.
 */
async function enrichEventsWithParticipantProfiles(events: NormalizedEvent[]): Promise<void> {
  for (const event of events) {
    if (event.platform !== 'facebook' && event.platform !== 'instagram') continue;
    if (!event.accountRef || !event.conversation?.ref) continue;
    if (event.conversation.participant?.name) continue;

    const accountResult = (await db.execute(sql`
      SELECT id, tenant_id, display_name
      FROM accounts
      WHERE platform = ${event.platform} AND platform_account_ref = ${event.accountRef}
      LIMIT 1
    `)) as unknown as {
      rows: Array<{ id: string; tenant_id: string; display_name: string | null }>;
    };
    const account = accountResult.rows[0];
    if (!account) continue;

    const participantRef = String(event.conversation.ref);
    const profile = await participantProfileFor({
      platform: event.platform,
      accountId: account.id,
      tenantId: account.tenant_id,
      accountRef: event.accountRef,
      displayName: account.display_name,
      participantRef,
    });
    const patch: ParticipantProfile = profile ?? {
      handle: participantRef,
      platformUserRef: participantRef,
    };
    event.conversation = {
      ...event.conversation,
      participant: { ...(event.conversation.participant ?? {}), ...patch },
    };
  }
}

/** Backfill names for existing Messenger/Instagram conversations missing one. */
async function enrichMissingConversationParticipants(): Promise<{ updated: number }> {
  const result = (await db.execute(sql`
    SELECT c.id, c.platform_thread_ref, a.id AS account_id, a.tenant_id, a.platform,
           a.platform_account_ref, a.display_name
    FROM conversations c
    JOIN accounts a ON a.id = c.account_id
    WHERE a.platform IN ('facebook', 'instagram')
      AND a.status = 'active'
      AND (c.participant->>'name' IS NULL OR c.participant->>'name' = '')
    ORDER BY c.last_message_at DESC NULLS LAST
    LIMIT 25
  `)) as unknown as {
    rows: Array<{
      id: string;
      platform_thread_ref: string;
      account_id: string;
      tenant_id: string;
      platform: 'facebook' | 'instagram';
      platform_account_ref: string;
      display_name: string | null;
    }>;
  };

  let updated = 0;
  for (const row of result.rows) {
    const participantRef = String(row.platform_thread_ref ?? '').trim();
    if (!participantRef) continue;
    const profile = await participantProfileFor({
      platform: row.platform,
      accountId: row.account_id,
      tenantId: row.tenant_id,
      accountRef: row.platform_account_ref,
      displayName: row.display_name,
      participantRef,
    });
    const patch: ParticipantProfile = profile ?? {
      handle: participantRef,
      platformUserRef: participantRef,
    };
    await db.execute(sql`
      UPDATE conversations
      SET participant = COALESCE(participant, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb,
          updated_at = now()
      WHERE id = ${row.id}
    `);
    updated += 1;
  }
  return { updated };
}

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

    if (claimed.platform === 'facebook' && claimed.eventName === 'facebook.comment') {
      const normalized = claimed.payload['facebookComment'];
      const outcome = normalized
        ? await applyFacebookCommentEvent(
            normalized as Parameters<typeof applyFacebookCommentEvent>[0]
          )
        : { applied: false as const, reason: 'missing_comment_payload' };
      if (!outcome.applied) log(`facebook comment ${claimed.id}: ${outcome.reason ?? 'skipped'}`);
      await markApplied(claimed);
      return;
    }

    if (claimed.platform === 'instagram' && claimed.eventName === 'instagram.comment') {
      const normalized = claimed.payload['instagramComment'];
      const outcome = normalized
        ? await applyInstagramCommentEvent(
            normalized as Parameters<typeof applyInstagramCommentEvent>[0]
          )
        : { applied: false as const, reason: 'missing_comment_payload' };
      if (!outcome.applied) log(`instagram comment ${claimed.id}: ${outcome.reason ?? 'skipped'}`);
      await markApplied(claimed);
      return;
    }

    const events = parseWithAdapter(claimed.platform, claimed.payload);
    await enrichEventsWithParticipantProfiles(events);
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

// ─────────────────────────── messages.send ─────────────────────────────

registerHandler(QUEUE_NAMES.sendMessage, async (payload) => {
  const jobId = String(payload['jobId'] ?? payload['id'] ?? '');
  if (!jobId) return;

  const job = await claimWhatsAppSendJob(jobId);
  if (!job) return; // already claimed/processed; safe no-op

  const fail = async (
    state: 'failed' | 'outcome_unknown',
    code: string,
    message: string
  ): Promise<void> => {
    await failWhatsAppSendJob({
      jobId: job.jobId,
      messageId: job.messageId,
      accountId: job.accountId,
      state,
      code,
      message,
    }).catch((error: unknown) => {
      log(`whatsapp job ${job.jobId} settle failed: ${msg(error)}`);
    });
  };

  if (job.accountStatus !== 'active') {
    await fail('failed', 'account_not_connected', 'This WhatsApp account is not active.');
    return;
  }

  const type = job.payload.type ?? 'text';
  if (type !== 'template') {
    const window = await whatsappConversationWindow(job.conversationId);
    if (!window.withinWindow) {
      await fail(
        'failed',
        'customer_window_closed',
        'Outside WhatsApp’s 24-hour customer service window.'
      );
      return;
    }
  }

  try {
    const adapter = resolve('whatsapp');
    if (!adapter.inbox?.send) {
      await fail('failed', 'not_implemented', 'WhatsApp inbox sending is not available.');
      return;
    }

    const credential = await readCredential(job.accountId);
    const sent = await adapter.inbox.send(
      {
        id: job.accountId,
        platform: 'whatsapp',
        platformAccountRef: job.platformAccountRef,
      },
      {
        token: credential.token,
        refreshToken: credential.refreshToken,
        accountRef: credential.accountRef,
        expiresAt: credential.expiresAt,
        extra: credential.extra,
      },
      { ref: job.recipient },
      {
        text: job.payload.text ?? '',
        type: job.payload.type,
        template: job.payload.template,
        media: job.payload.media,
        interactive: job.payload.interactive,
        replyTo: job.payload.replyTo,
      },
      job.jobId
    );

    await completeWhatsAppSendJob({
      jobId: job.jobId,
      messageId: job.messageId,
      accountId: job.accountId,
      providerMessageRef: sent.ref,
      providerResponse: { status: sent.status },
    });
    log(`whatsapp ${job.messageId} accepted (${sent.ref})`);
  } catch (error) {
    const message = msg(error);
    if (error instanceof AuthExpired) {
      await fail('failed', 'auth_expired', message);
    } else if (error instanceof ValidationFailed) {
      await fail('failed', 'validation_failed', message);
    } else if (error instanceof PlatformLimitation) {
      await fail('failed', 'platform_limitation', message);
    } else if (error instanceof ProviderUnavailable) {
      const rateLimited = /rate limit|quota/i.test(message);
      await fail(
        rateLimited ? 'failed' : 'outcome_unknown',
        rateLimited ? 'rate_limited' : 'provider_unavailable',
        message
      );
    } else {
      await fail('outcome_unknown', 'send_outcome_unknown', message);
    }
    log(`whatsapp ${job.messageId} failed: ${message}`);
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
    Array<{ assetId: string; url: string; contentType?: string; bytes: Buffer }>
  >();
  async function mediaForPost(postId: string) {
    const cached = mediaCache.get(postId);
    if (cached) return cached;

    const assets = await listPostMedia(postId);
    const media = assets
      .filter((asset) => asset.bytes.length > 0)
      .map((asset) => ({
        assetId: asset.assetId,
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
      // Instagram and Threads fetch media server-side, so they need a
      // short-lived signed public URL. Threads gets a longer TTL so Meta can
      // download and process carousel/video assets.
      const legMedia =
        leg.platform === 'instagram'
          ? media.map((asset) => ({
              ...asset,
              url: signedMediaPublicUrl(asset.assetId),
            }))
          : leg.platform === 'threads'
            ? media.map((asset) => ({
                ...asset,
                url: signedMediaPublicUrl(asset.assetId, 3600),
              }))
            : media;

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

      let adapterCredential = {
        token: credential.token,
        refreshToken: credential.refreshToken,
        accountRef: credential.accountRef,
        expiresAt: credential.expiresAt,
        extra: credential.extra,
      };

      // Facebook Graph calls need the tenant app secret for appsecret_proof.
      // It is loaded here from the encrypted OAuth app row and passed only in
      // memory to the adapter; it is never stored on the post.
      let facebookAppSecret: string | undefined;
      if (leg.platform === 'facebook') {
        const app = await getOAuthAppSecret(await tenantOf(leg.accountId), 'facebook').catch(
          () => null
        );
        facebookAppSecret = app?.clientSecret ?? process.env.FACEBOOK_APP_SECRET;
      }

      const threadsState =
        leg.platform === 'threads'
          ? await getThreadsPublishState(leg.postId, leg.accountId).catch(() => null)
          : null;

      const execute = () =>
        adapter.publish!.execute(
          {
            postId: leg.postId,
            accountId: leg.accountId,
            platform: leg.platform as never,
            // The content and audience travel with the leg; an adapter that does
            // not use them simply ignores them.
            content: leg.content ?? undefined,
            options: {
              ...leg.options,
              visibility:
                leg.visibility ??
                (typeof leg.options?.visibility === 'string'
                  ? leg.options.visibility
                  : undefined),
              ...(leg.platform === 'facebook' && facebookAppSecret
                ? { facebookAppSecret }
                : {}),
              ...(threadsState ? { threadsState } : {}),
              accountRef: leg.accountRef,
              chatId,
            },
            ...(leg.platform === 'threads'
              ? {
                  onProgress: async (progress: Record<string, unknown>) => {
                    const value = (key: string): unknown => progress[key];
                    await saveThreadsPublishState({
                      postId: leg.postId,
                      accountId: leg.accountId,
                      ...(typeof value('stage') === 'string'
                        ? { stage: String(value('stage')) }
                        : {}),
                      ...(typeof value('containerId') === 'string'
                        ? { containerId: String(value('containerId')) }
                        : value('containerId') === null
                          ? { containerId: null }
                          : {}),
                      ...(Array.isArray(value('childIds'))
                        ? { childIds: (value('childIds') as unknown[]).map(String) }
                        : {}),
                      ...(typeof value('providerPostId') === 'string'
                        ? { providerPostId: String(value('providerPostId')) }
                        : value('providerPostId') === null
                          ? { providerPostId: null }
                          : {}),
                      ...(typeof value('permalink') === 'string'
                        ? { permalink: String(value('permalink')) }
                        : value('permalink') === null
                          ? { permalink: null }
                          : {}),
                      ...(typeof value('lastError') === 'string'
                        ? { lastError: String(value('lastError')) }
                        : {}),
                    });
                  },
                }
              : {}),
          },
          legMedia,
          adapterCredential
        );

      let result = await execute();

      // A provider can report an expired access token as a per-leg error rather
      // than throwing. Refresh once, persist the rotated pair, and retry safely.
      if (
        result.status !== 'published' &&
        result.error?.code === 'auth_expired' &&
        adapter.connect.refresh &&
        adapterCredential.refreshToken
      ) {
        const tenantId = await tenantOf(leg.accountId);
        const app = await getOAuthAppSecret(tenantId, leg.platform).catch(() => null);

        const refreshed = await adapter.connect.refresh(
          {
            id: leg.accountId,
            platform: leg.platform as never,
            platformAccountRef: leg.accountRef,
          },
          adapterCredential,
          toConnectApp(app)
        );

        await storeCredential(leg.accountId, refreshed);

        adapterCredential = {
          token: refreshed.token,
          refreshToken: refreshed.refreshToken,
          accountRef: refreshed.accountRef,
          expiresAt: refreshed.expiresAt,
          extra: refreshed.extra,
        };

        result = await execute();
      }

      const nextAttempt = leg.attempts + 1;
      const exhausted = result.status !== 'published' && nextAttempt >= 5;
      const backoffMs = Math.min(
        10 * 60_000,
        30_000 * 2 ** Math.min(Math.max(nextAttempt - 1, 0), 5)
      );

      await updateTargetStatus({
        postId: leg.postId,
        accountId: leg.accountId,
        status:
          result.status === 'published' ? 'published' : exhausted ? 'failed' : 'pending',
        platformPostRef: result.platformPostRef,
        platformUrl: result.platformUrl,
        errorCode: result.error?.code ?? null,
        errorMessage:
          result.error?.message ?? (exhausted ? 'Retry limit reached.' : null),
        warningCode: result.status === 'published' ? result.warning?.code ?? null : null,
        warningMessage: result.status === 'published' ? result.warning?.message ?? null : null,
        nextAttemptAt:
          result.status === 'published' || exhausted
            ? null
            : new Date(Date.now() + backoffMs).toISOString(),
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

  // A crash between claim and update leaves a leg in `publishing` with no job.
  // Recover stale claims; 15 minutes is longer than any expected image upload.
  const stale = (await db.execute(sql`
    UPDATE post_targets
    SET status = 'pending', next_attempt_at = now(), updated_at = now()
    WHERE status = 'publishing'
      AND updated_at < now() - interval '15 minutes'
    RETURNING post_id
  `)) as unknown as { rows: Array<{ post_id: string }> };

  if (stale.rows.length > 0) {
    log(`requeued ${stale.rows.length} stale publishing leg(s)`);
  }

  const posts = (await db.execute(sql`
    SELECT post_id FROM post_targets WHERE status = 'pending'
    AND (next_attempt_at IS NULL OR next_attempt_at <= now())
    LIMIT 20
  `)) as unknown as { rows: Array<{ post_id: string }> };

  for (const row of posts.rows) {
    await enqueue(QUEUE_NAMES.dispatchPost, row.post_id, {}, { retry: true });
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

/**
 * Bluesky DM sync.
 *
 * Preferred path: the provider's opaque chat-log cursor. When the PDS does not
 * implement getLog, the worker falls back to recent conversation history. The
 * cursor advances only after every item in the page is durably ingested, so a
 * crash replays and deduplication absorbs it. Pre-connection history is marked
 * historical and does not emit customer notifications.
 */
const blueskyWarned = new Set<string>();

interface BlueskyAccountRow {
  id: string;
  tenant_id: string;
  platform_account_ref: string;
  display_name: string | null;
  capabilities: Record<string, unknown> | null;
}

async function pollBlueskyInbound(): Promise<{ processed: number }> {
  const result = (await db.execute(sql`
    SELECT id, tenant_id, platform_account_ref, display_name, capabilities
    FROM accounts
    WHERE platform = 'bluesky' AND status = 'active'
  `)) as unknown as { rows: BlueskyAccountRow[] };

  let processed = 0;

  for (const account of result.rows) {
    const capabilities = account.capabilities as { inbox?: boolean } | null;
    if (capabilities && capabilities.inbox === false) continue;

    let credential: Awaited<ReturnType<typeof readCredential>>;
    try {
      credential = await readCredential(account.id);
    } catch {
      continue;
    }

    const adapter = resolve('bluesky');
    if (!adapter.inbox) continue;

    const adapterAccount = {
      id: account.id,
      platform: 'bluesky' as const,
      platformAccountRef: account.platform_account_ref,
      displayName: account.display_name ?? undefined,
    };

    const call = async <T>(fn: (cred: typeof credential) => Promise<T>): Promise<T> => {
      try {
        return await fn(credential);
      } catch (error) {
        if (
          !(error instanceof AuthExpired) ||
          !credential.refreshToken ||
          !adapter.connect.refresh
        ) {
          throw error;
        }
        credential = await adapter.connect.refresh(adapterAccount, credential);
        await storeCredential(account.id, credential);
        return fn(credential);
      }
    };

    let state: { cursor: string | null; bootstrapped: boolean } = {
      cursor: null,
      bootstrapped: false,
    };

    try {
      state = await getBlueskyInboxState(account.id);
    } catch (error) {
      log(`bluesky state read failed for ${account.id}: ${msg(error)}`);
    }

    const historical = !state.cursor && !state.bootstrapped;

    const ingest = async (
      message: RawMessage,
      participant: Record<string, unknown>,
      viaLog: boolean
    ): Promise<boolean> => {
      if (!message.ref || !message.conversationRef) return true;
      // History polling is inbound-only; the chat log carries both directions so
      // an outbound row can reconcile with its provider message id.
      if (!viaLog && message.direction !== 'inbound') return true;

      const eventId = `bluesky_${message.conversationRef}_${message.ref}`;
      const payload = {
        type: 'bluesky.dm',
        accountRef: account.platform_account_ref,
        conversationRef: message.conversationRef,
        participant,
        historical,
        message: {
          ref: message.ref,
          direction: message.direction,
          text: message.text,
          sentAt: message.sentAt ?? new Date().toISOString(),
        },
      };

      try {
        const outcome = await ingestEvent({
          id: eventId,
          platform: 'bluesky',
          eventName: 'message.received',
          payload,
        });
        if (outcome !== 'duplicate') {
          await enqueue(QUEUE_NAMES.applyEvent, eventId);
          processed += 1;
        }
        return true;
      } catch (error) {
        log(`bluesky ingest failed ${eventId}: ${msg(error)}`);
        return false;
      }
    };

    let conversationMap = new Map<string, RawConversation>();

    try {
      const conversations = await call((cred) =>
        adapter.inbox!.listConversations(adapterAccount, cred)
      );
      conversationMap = new Map(conversations.items.map((conversation) => [conversation.ref, conversation]));
    } catch (error) {
      // Participants are a display nicety, but a failure here is still a sync
      // problem: record it so the Channels/Events surface can show it.
      await recordBlueskySyncFailure(account.id, account.tenant_id, msg(error));
      if (!blueskyWarned.has(`map:${account.id}`)) {
        blueskyWarned.add(`map:${account.id}`);
        log(
          `bluesky conversation map unavailable for ${account.platform_account_ref}: ${msg(error)}`
        );
      }
    }

    if (adapter.inbox.sync) {
      try {
        const page = await call((cred) =>
          adapter.inbox!.sync!(adapterAccount, cred, state.cursor ?? undefined)
        );

        let ok = true;
        for (const message of page.items) {
          const participant = (conversationMap.get(message.conversationRef)?.participant ??
            {}) as Record<string, unknown>;
          if (!(await ingest(message, participant, true))) {
            ok = false;
            break;
          }
        }

        if (ok) {
          await markBlueskySyncSuccess(account.id, account.tenant_id, page.nextCursor ?? null);
          continue;
        }

        await recordBlueskySyncFailure(account.id, account.tenant_id, 'chat log ingest failed');
      } catch (error) {
        await recordBlueskySyncFailure(account.id, account.tenant_id, msg(error));
        if (!blueskyWarned.has(`log:${account.id}`)) {
          blueskyWarned.add(`log:${account.id}`);
          log(
            `bluesky chat log unavailable for ${account.platform_account_ref}; using history: ${msg(error)}`
          );
        }
      }
    }

    // Fallback: recent conversation history. Inbound-only and deduped.
    if (conversationMap.size === 0) {
      try {
        const conversations = await call((cred) =>
          adapter.inbox!.listConversations(adapterAccount, cred)
        );
        conversationMap = new Map(
          conversations.items.map((conversation) => [conversation.ref, conversation])
        );
      } catch (error) {
        if (!blueskyWarned.has(account.id)) {
          blueskyWarned.add(account.id);
          log(`bluesky sync stalled for ${account.platform_account_ref}: ${msg(error)}`);
        }
        continue;
      }
    }

    let fallbackOk = true;

    for (const conversation of [...conversationMap.values()].slice(0, 10)) {
      let page: { items: RawMessage[] } | null = null;

      try {
        page = await call((cred) =>
          adapter.inbox!.listMessages(adapterAccount, cred, conversation)
        );
      } catch {
        fallbackOk = false;
        continue;
      }

      if (!page) continue;

      for (const message of page.items) {
        const participant = (conversation.participant ?? {}) as Record<string, unknown>;
        if (!(await ingest(message, participant, false))) fallbackOk = false;
      }
    }

    if (fallbackOk) {
      await markBlueskySyncSuccess(account.id, account.tenant_id, null);
    } else {
      await recordBlueskySyncFailure(account.id, account.tenant_id, 'history ingest failed');
    }
  }

  return { processed };
}

/**
 * YouTube processing is asynchronous: upload acceptance is not a finished
 * public video. Poll owned uploads until terminal and emit a customer event
 * once per terminal transition.
 */
const youtubeWarned = new Set<string>();

async function pollYoutubeProcessing(): Promise<{ checked: number }> {
  const result = (await db.execute(sql`
    SELECT pt.post_id, pt.account_id, pt.platform_post_ref AS video_id,
           p.options->>'title' AS title,
           a.platform_account_ref AS account_ref,
           a.display_name AS channel_title,
           a.tenant_id, a.profile_id,
           yv.processing_status AS previous_status
    FROM post_targets pt
    JOIN posts p ON p.id = pt.post_id
    JOIN accounts a ON a.id = pt.account_id
    LEFT JOIN youtube_videos yv
      ON yv.post_id = pt.post_id AND yv.account_id = pt.account_id
    WHERE pt.platform = 'youtube'
      AND pt.status = 'published'
      AND pt.platform_post_ref IS NOT NULL
      AND pt.updated_at > now() - interval '7 days'
      AND (yv.processing_status IS NULL OR yv.processing_status NOT IN ('succeeded', 'failed'))
      AND (yv.last_polled_at IS NULL OR yv.last_polled_at < now() - interval '2 minutes')
    ORDER BY pt.updated_at DESC
    LIMIT 10
  `)) as unknown as {
    rows: Array<{
      post_id: string;
      account_id: string;
      video_id: string;
      title: string | null;
      account_ref: string;
      channel_title: string | null;
      tenant_id: string;
      profile_id: string;
      previous_status: string | null;
    }>;
  };

  let checked = 0;

  for (const row of result.rows) {
    let credential: Awaited<ReturnType<typeof readCredential>>;
    try {
      credential = await readCredential(row.account_id);
    } catch {
      continue;
    }

    const adapter = resolve('youtube');
    const statusFn = adapter.publish?.status;
    if (!statusFn) continue;

    const account = {
      id: row.account_id,
      platform: 'youtube' as const,
      platformAccountRef: row.account_ref,
      displayName: row.channel_title ?? undefined,
    };

    const call = async <T>(fn: (cred: typeof credential) => Promise<T>): Promise<T> => {
      try {
        return await fn(credential);
      } catch (error) {
        if (
          !(error instanceof AuthExpired) ||
          !credential.refreshToken ||
          !adapter.connect.refresh
        ) {
          throw error;
        }
        const app = await getOAuthAppSecret(row.tenant_id, 'youtube').catch(() => null);
        credential = await adapter.connect.refresh(account, credential, toConnectApp(app));
        await storeCredential(row.account_id, credential);
        return fn(credential);
      }
    };

    let status: Awaited<ReturnType<typeof statusFn>>;
    try {
      status = await call((cred) => statusFn(account, cred, row.video_id));
    } catch (error) {
      if (!youtubeWarned.has(row.video_id)) {
        youtubeWarned.add(row.video_id);
        log(`youtube status ${row.video_id}: ${msg(error)}`);
      }
      continue;
    }

    await db.execute(sql`
      INSERT INTO youtube_videos
        (post_id, account_id, video_id, title, privacy_status, upload_status,
         processing_status, last_polled_at, updated_at)
      VALUES (${row.post_id}, ${row.account_id}, ${row.video_id}, ${row.title},
              ${status.privacyStatus ?? null}, ${status.uploadStatus ?? null},
              ${status.processingStatus ?? null}, now(), now())
      ON CONFLICT (post_id, account_id) DO UPDATE SET
        video_id          = EXCLUDED.video_id,
        title             = COALESCE(EXCLUDED.title, youtube_videos.title),
        privacy_status    = EXCLUDED.privacy_status,
        upload_status     = EXCLUDED.upload_status,
        processing_status = EXCLUDED.processing_status,
        last_polled_at    = now(),
        updated_at        = now()
    `);

    checked += 1;

    const processing = status.processingStatus;
    if (
      processing &&
      (processing === 'succeeded' || processing === 'failed') &&
      processing !== row.previous_status
    ) {
      const profile = (await db.execute(sql`
        SELECT external_id FROM profiles WHERE id = ${row.profile_id} LIMIT 1
      `)) as unknown as { rows: Array<{ external_id: string }> };

      const base = buildEvent({
        type: processing === 'succeeded' ? 'video.processed' : 'video.failed',
        tenant: {
          profileId: row.profile_id,
          externalId: profile.rows[0]?.external_id ?? '',
        },
        channel: { platform: 'youtube', accountId: row.account_id },
        post: {
          id: row.post_id,
          externalVideoId: row.video_id,
          processingStatus: processing,
          privacyStatus: status.privacyStatus ?? null,
          uploadStatus: status.uploadStatus ?? null,
        },
      });

      await fanOut(
        {
          ...base,
          eventId: `evt_youtube_${row.video_id}_${processing}`,
          occurredAt: new Date().toISOString(),
        },
        row.tenant_id
      ).catch((error: unknown) => {
        log(`youtube event fan-out failed: ${msg(error)}`);
      });

      log(`youtube ${row.video_id}: ${processing}`);
    }
  }

  return { checked };
}

/**
 * Comments fallback: pull recent Page post comments from Graph. Meta feed
 * webhooks remain the live path, but Page-authored comments and some delivery
 * gaps never produce a webhook event, so each active Page is polled too.
 */
const facebookCommentSyncWarned = new Set<string>();

async function pollFacebookComments(): Promise<{ synced: number; accounts: number }> {
  if (config.FACEBOOK_COMMENTS_ENABLED === 'false') {
    return { synced: 0, accounts: 0 };
  }
  const result = (await db.execute(sql`
    SELECT id, tenant_id, platform_account_ref AS page_id
    FROM accounts
    WHERE platform = 'facebook'
      AND status = 'active'
      AND platform_account_ref NOT LIKE '%:unselected'
  `)) as unknown as {
    rows: Array<{ id: string; tenant_id: string; page_id: string }>;
  };

  let synced = 0;
  for (const account of result.rows) {
    try {
      const credential = await readCredential(account.id);
      const app = await getOAuthAppSecret(account.tenant_id, 'facebook').catch(() => null);
      const appSecret = app?.clientSecret ?? config.FACEBOOK_APP_SECRET ?? '';
      const comments = await fetchFacebookComments({
        pageId: account.page_id,
        pageToken: credential.token,
        appSecret,
      });
      synced += await importFacebookComments({
        tenantId: account.tenant_id,
        accountId: account.id,
        pageId: account.page_id,
        comments,
      });
      facebookCommentSyncWarned.delete(account.id);
    } catch (error) {
      if (!facebookCommentSyncWarned.has(account.id)) {
        facebookCommentSyncWarned.add(account.id);
        log(`facebook comments sync stalled for ${account.page_id}: ${msg(error)}`);
      }
    }
  }
  return { synced, accounts: result.rows.length };
}

/**
 * Threads public replies: poll replies on recently published Threads posts for
 * active profiles. Feature-gated by THREADS_REPLIES_ENABLED; webhooks are not
 * required for this initial replies phase.
 */
const threadsReplySyncWarned = new Set<string>();

async function pollThreadsReplies(): Promise<{ synced: number; accounts: number }> {
  if (process.env.THREADS_REPLIES_ENABLED !== 'true') return { synced: 0, accounts: 0 };
  const result = (await db.execute(sql`
    SELECT id, tenant_id, username
    FROM accounts
    WHERE platform = 'threads' AND status = 'active'
  `)) as unknown as {
    rows: Array<{ id: string; tenant_id: string; username: string | null }>;
  };

  let synced = 0;
  for (const account of result.rows) {
    try {
      const credential = await readCredential(account.id);
      const targets = (await db.execute(sql`
        SELECT DISTINCT platform_post_ref AS root_post_id
        FROM post_targets
        WHERE account_id = ${account.id}
          AND platform = 'threads'
          AND status = 'published'
          AND platform_post_ref IS NOT NULL
        ORDER BY platform_post_ref DESC
        LIMIT 25
      `)) as unknown as { rows: Array<{ root_post_id: string }> };
      for (const target of targets.rows) {
        const replies = await fetchThreadsReplies({
          token: credential.token,
          postId: target.root_post_id,
          version: credential.extra?.graphVersion,
        });
        for (const reply of replies) {
          // Keep replies authored by the connected profile too: users often
          // comment as their own profile, and the Comments UI labels them as
          // account comments rather than dropping them.
          const fromProfile =
            Boolean(account.username) && reply.username === account.username;
          await upsertThreadsReply({
            tenantId: account.tenant_id,
            accountId: account.id,
            rootPostId: target.root_post_id,
            parentReplyId: target.root_post_id,
            providerReplyId: reply.id,
            authorUsername: reply.username ?? null,
            text: reply.text ?? null,
            permalink: reply.permalink ?? null,
            createdTime: reply.timestamp ?? null,
            direction: fromProfile ? 'outbound' : 'inbound',
          });
          synced += 1;
        }
      }
      threadsReplySyncWarned.delete(account.id);
    } catch (error) {
      if (!threadsReplySyncWarned.has(account.id)) {
        threadsReplySyncWarned.add(account.id);
        log(`threads replies sync stalled for ${account.id}: ${msg(error)}`);
      }
    }
  }
  return { synced, accounts: result.rows.length };
}

async function main(): Promise<void> {
  log(`started · concurrency ${config.WORKER_CONCURRENCY}`);
  log(`redis ${config.REDIS_URL}`);

  startWorkers();

  const timers = [
    setInterval(() => void sweep().catch((e) => log(`sweep: ${msg(e)}`)), 5_000),
    // Durable WhatsApp jobs: a Redis failure must never strand a queued send.
    setInterval(
      () =>
        void sweepWhatsAppQueuedJobs()
          .then((count) => {
            if (count > 0) log(`whatsapp sweep: ${count} queued job(s)`);
          })
          .catch((e) => log(`whatsapp sweep: ${msg(e)}`)),
      15_000
    ),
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
    // Bluesky has no private-DM webhook. 0 disables the poll entirely.
    ...(Number(process.env.BLUESKY_DM_SYNC_INTERVAL_SECONDS ?? 30) > 0
      ? [
          setInterval(
            () =>
              void pollBlueskyInbound()
                .then((result) => {
                  if (result.processed > 0) {
                    log(`bluesky inbound: ${result.processed} new message(s)`);
                  }
                })
                .catch((e) => log(`bluesky poll: ${msg(e)}`)),
            Math.max(
              15_000,
              Number(process.env.BLUESKY_DM_SYNC_INTERVAL_SECONDS ?? 30) * 1000
            )
          ),
        ]
      : []),
    // Upload acceptance is not processing completion; poll YouTube status.
    ...(Number(process.env.YOUTUBE_PROCESSING_SYNC_INTERVAL_SECONDS ?? 60) > 0
      ? [
          setInterval(
            () =>
              void pollYoutubeProcessing()
                .then((result) => {
                  if (result.checked > 0) {
                    log(`youtube status: ${result.checked} video(s) checked`);
                  }
                })
                .catch((e) => log(`youtube status poll: ${msg(e)}`)),
            Math.max(
              30_000,
              Number(process.env.YOUTUBE_PROCESSING_SYNC_INTERVAL_SECONDS ?? 60) * 1000
            )
          ),
        ]
      : []),
    // Facebook feed webhooks can omit Page-authored comments; keep recent post
    // comments synced via Graph as a fallback. 0 disables the poll entirely.
    ...(Number(process.env.FACEBOOK_COMMENT_SYNC_INTERVAL_SECONDS ?? 20) > 0
      ? [
          setInterval(
            () =>
              void pollFacebookComments()
                .then((result) => {
                  if (result.synced > 0) {
                    log(`facebook comments: ${result.synced} synced`);
                  }
                })
                .catch((e) => log(`facebook comments poll: ${msg(e)}`)),
            Math.max(
              10_000,
              Number(process.env.FACEBOOK_COMMENT_SYNC_INTERVAL_SECONDS ?? 20) * 1000
            )
          ),
        ]
      : []),
    // Threads public replies polling (feature-gated). Run every 60 seconds.
    ...(process.env.THREADS_REPLIES_ENABLED === 'true'
      ? [
          setInterval(
            () =>
              void pollThreadsReplies()
                .then((result) => {
                  if (result.synced > 0) log(`threads replies: ${result.synced} synced`);
                })
                .catch((e) => log(`threads replies poll: ${msg(e)}`)),
            60_000
          ),
        ]
      : []),
    // Backfill Messenger/Instagram participant names for older or unresolved conversations.
    setInterval(
      () =>
        void enrichMissingConversationParticipants()
          .then((result) => {
            if (result.updated > 0) log(`participant names refreshed: ${result.updated}`);
          })
          .catch((e) => log(`participant refresh: ${msg(e)}`)),
      5 * 60 * 1000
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
  await pollFacebookComments()
    .then((result) => {
      if (result.synced > 0) log(`facebook comments initial sync: ${result.synced}`);
    })
    .catch((e) => log(`facebook comments initial sync: ${msg(e)}`));
  await enrichMissingConversationParticipants()
    .then((result) => {
      if (result.updated > 0) log(`participant names initial refresh: ${result.updated}`);
    })
    .catch((e) => log(`participant names initial refresh: ${msg(e)}`));
}

void main();
