import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Attachment, ConnectedAccount, MessageStatus } from '@relay/adapters';
import { db, rows } from '../db/client';
import { config, publicBaseUrl } from '../config';
import type { Scope } from './scope';
import { assertProfile } from './scope';
import { NotFoundError } from './profiles';
import {
  findAccountByPlatformRef,
  getAccount,
  readCredential,
  setAccountHealth,
  upsertAccount,
  type Account,
} from './accounts';
import { bodyHash, getConversation, upsertConversation } from './inbox';
import { buildEvent, fanOut } from './outbound';
import { enqueue, QUEUE_NAMES } from '../jobs/queue';

const WINDOW_HOURS = 24;

function appError(message: string, status = 400, code = 'validation'): Error {
  return Object.assign(new Error(message), { status, code });
}

export function whatsappEnabled(): boolean {
  return config.WHATSAPP_ENABLED === 'true';
}

export function whatsappConfigured(): boolean {
  return (
    whatsappEnabled() &&
    Boolean(config.WHATSAPP_APP_ID) &&
    Boolean(config.WHATSAPP_APP_SECRET) &&
    Boolean(config.WHATSAPP_VERIFY_TOKEN)
  );
}

export function whatsappGraphVersion(): string {
  return config.WHATSAPP_GRAPH_API_VERSION ?? 'v27.0';
}

export function whatsappWebhookUrl(): string {
  return `${publicBaseUrl()}/api/webhooks/whatsapp`;
}

export interface WhatsAppAccountView {
  id: string;
  displayName: string | null;
  status: string;
  needsReconnect: boolean;
  issues: string[];
  wabaId: string | null;
  phoneNumberId: string | null;
  displayPhone: string | null;
  verifiedName: string | null;
  appId: string | null;
  credentialsVerifiedAt: string | null;
  subscriptionVerifiedAt: string | null;
  lastWebhookAt: string | null;
  lastSuccessfulSendAt: string | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  webhookUrl: string;
}

export async function listWhatsAppAccounts(
  scope: Scope,
  profileId: string
): Promise<WhatsAppAccountView[]> {
  assertProfile(scope, profileId);
  const result = await db.execute(sql`
    SELECT a.id, a.display_name, a.status, a.needs_reconnect, a.issues,
           w.waba_id, w.phone_number_id, w.display_phone, w.verified_name, w.app_id,
           w.credentials_verified_at, w.subscription_verified_at, w.last_webhook_at,
           w.last_successful_send_at, w.last_error_code, w.last_error_at
    FROM accounts a
    LEFT JOIN whatsapp_accounts w ON w.account_id = a.id
    WHERE a.profile_id = ${profileId}
      AND a.tenant_id = ${scope.tenantId}
      AND a.platform = 'whatsapp'
    ORDER BY a.created_at DESC
  `);
  return rows<{
    id: string;
    display_name: string | null;
    status: string;
    needs_reconnect: boolean;
    issues: string[] | null;
    waba_id: string | null;
    phone_number_id: string | null;
    display_phone: string | null;
    verified_name: string | null;
    app_id: string | null;
    credentials_verified_at: string | null;
    subscription_verified_at: string | null;
    last_webhook_at: string | null;
    last_successful_send_at: string | null;
    last_error_code: string | null;
    last_error_at: string | null;
  }>(result).map((row) => ({
    id: row.id,
    displayName: row.display_name,
    status: row.status,
    needsReconnect: row.needs_reconnect,
    issues: row.issues ?? [],
    wabaId: row.waba_id,
    phoneNumberId: row.phone_number_id,
    displayPhone: row.display_phone,
    verifiedName: row.verified_name,
    appId: row.app_id,
    credentialsVerifiedAt: row.credentials_verified_at,
    subscriptionVerifiedAt: row.subscription_verified_at,
    lastWebhookAt: row.last_webhook_at,
    lastSuccessfulSendAt: row.last_successful_send_at,
    lastErrorCode: row.last_error_code,
    lastErrorAt: row.last_error_at,
    webhookUrl: whatsappWebhookUrl(),
  }));
}

export async function saveWhatsAppAccount(input: {
  scope: Scope;
  profileId: string;
  connected: ConnectedAccount;
  label?: string;
  capabilities: Record<string, unknown>;
}): Promise<Account> {
  assertProfile(input.scope, input.profileId);
  const phoneNumberId = input.connected.platformAccountRef;
  const existing = await findAccountByPlatformRef('whatsapp', phoneNumberId);
  if (existing && existing.tenantId !== input.scope.tenantId) {
    throw appError('This WhatsApp phone number is already connected to another workspace.', 409, 'conflict');
  }

  const extra = input.connected.credential.extra ?? {};
  const wabaId = String(extra['wabaId'] ?? '');
  const appId = String(extra['appId'] ?? config.WHATSAPP_APP_ID ?? '');
  if (!wabaId) throw appError('The WhatsApp connection is missing its WABA ID.');
  if (!appId) {
    throw appError('Set WHATSAPP_APP_ID before connecting a WhatsApp account.', 409, 'whatsapp_not_configured');
  }

  const account = await upsertAccount({
    profileId: input.profileId,
    tenantId: input.scope.tenantId,
    platform: 'whatsapp',
    platformAccountRef: phoneNumberId,
    displayName: input.connected.displayName ?? input.label ?? phoneNumberId,
    username: String(extra['displayPhone'] ?? phoneNumberId),
    status: 'active',
    capabilities: { ...input.capabilities, publish: false, inbox: true },
    credential: input.connected.credential,
  });

  await db.execute(sql`
    INSERT INTO whatsapp_accounts
      (account_id, tenant_id, app_id, waba_id, phone_number_id, display_phone,
       verified_name, business_portfolio_id, credentials_verified_at, updated_at)
    VALUES
      (${account.id}, ${input.scope.tenantId}, ${appId}, ${wabaId}, ${phoneNumberId},
       ${String(extra['displayPhone'] ?? '') || null},
       ${String(extra['verifiedName'] ?? '') || null},
       ${String(extra['businessPortfolioId'] ?? '') || null},
       now(), now())
    ON CONFLICT (account_id) DO UPDATE SET
      tenant_id = EXCLUDED.tenant_id,
      app_id = EXCLUDED.app_id,
      waba_id = EXCLUDED.waba_id,
      phone_number_id = EXCLUDED.phone_number_id,
      display_phone = EXCLUDED.display_phone,
      verified_name = EXCLUDED.verified_name,
      business_portfolio_id = EXCLUDED.business_portfolio_id,
      credentials_verified_at = now(),
      subscription_verified_at = CASE
        WHEN whatsapp_accounts.waba_id = EXCLUDED.waba_id
          THEN whatsapp_accounts.subscription_verified_at
        ELSE NULL END,
      last_error_code = NULL,
      last_error_at = NULL,
      updated_at = now()
  `);

  return account;
}

export async function markWhatsAppSubscription(accountId: string): Promise<void> {
  await db.execute(sql`
    UPDATE whatsapp_accounts
    SET subscription_verified_at = now(), updated_at = now()
    WHERE account_id = ${accountId}
  `);
}

export async function markWhatsAppWebhook(accountId: string): Promise<void> {
  await db.execute(sql`
    UPDATE accounts SET webhook_verified_at = now(), updated_at = now()
    WHERE id = ${accountId} AND platform = 'whatsapp'
  `);
  await db.execute(sql`
    UPDATE whatsapp_accounts SET last_webhook_at = now(), updated_at = now()
    WHERE account_id = ${accountId}
  `);
}

export async function markWhatsAppSendSuccess(accountId: string): Promise<void> {
  await db.execute(sql`
    UPDATE whatsapp_accounts
    SET last_successful_send_at = now(), last_error_code = NULL, last_error_at = NULL, updated_at = now()
    WHERE account_id = ${accountId}
  `);
}

export async function markWhatsAppError(
  accountId: string,
  code: string,
  message: string
): Promise<void> {
  await db.execute(sql`
    UPDATE whatsapp_accounts
    SET last_error_code = ${code}, last_error_at = now(), updated_at = now()
    WHERE account_id = ${accountId}
  `);
  if (code === 'auth_expired') {
    await setAccountHealth(accountId, {
      tokenValid: false,
      canPost: false,
      canFetch: false,
      needsReconnect: true,
      issues: [message],
    });
  }
}

export async function resolveWhatsAppWebhookAccount(
  phoneNumberId: string,
  wabaId: string
): Promise<{
  accountId: string;
  tenantId: string;
  profileId: string;
  appId: string;
  wabaId: string;
  phoneNumberId: string;
} | null> {
  const result = await db.execute(sql`
    SELECT a.id, a.tenant_id, a.profile_id, w.app_id, w.waba_id, w.phone_number_id
    FROM accounts a
    JOIN whatsapp_accounts w ON w.account_id = a.id
    WHERE a.platform = 'whatsapp'
      AND a.status = 'active'
      AND w.phone_number_id = ${phoneNumberId}
      AND w.waba_id = ${wabaId}
    LIMIT 1
  `);
  const found = rows<{
    id: string;
    tenant_id: string;
    profile_id: string;
    app_id: string;
    waba_id: string;
    phone_number_id: string;
  }>(result)[0];
  if (!found) return null;

  const configuredApp = config.WHATSAPP_APP_ID;
  if (configuredApp && found.app_id !== configuredApp) return null;

  return {
    accountId: found.id,
    tenantId: found.tenant_id,
    profileId: found.profile_id,
    appId: found.app_id,
    wabaId: found.waba_id,
    phoneNumberId: found.phone_number_id,
  };
}

export async function quarantineWhatsAppEvent(input: {
  eventKey: string;
  appId?: string | null;
  wabaId?: string | null;
  phoneNumberId?: string | null;
  reason: string;
}): Promise<void> {
  await db.execute(sql`
    INSERT INTO whatsapp_webhook_quarantine
      (event_key, app_id, waba_id, phone_number_id, reason)
    VALUES (${input.eventKey}, ${input.appId ?? null}, ${input.wabaId ?? null},
            ${input.phoneNumberId ?? null}, ${input.reason})
    ON CONFLICT (event_key) DO NOTHING
  `);
}

// ───────────────────────────── outbound ─────────────────────────────

export function normalizeWhatsAppRecipient(value: string | undefined): string {
  const trimmed = String(value ?? '').trim();
  const digits = trimmed.replace(/^\+/, '').replace(/[\s\-()]/g, '');
  if (!/^\d{7,15}$/.test(digits)) {
    throw appError('Enter an international WhatsApp number as digits (or +digits); do not omit the country code.');
  }
  return digits;
}

export async function whatsappConversationWindow(
  conversationId: string
): Promise<{ withinWindow: boolean; lastCustomerMessageAt: string | null; expiresAt: string | null }> {
  const result = await db.execute(sql`
    SELECT last_customer_message_at FROM conversations WHERE id = ${conversationId} LIMIT 1
  `);
  const found = rows<{ last_customer_message_at: string | null }>(result)[0];
  const last = found?.last_customer_message_at ?? null;
  if (!last) return { withinWindow: false, lastCustomerMessageAt: null, expiresAt: null };
  const expires = new Date(new Date(last).getTime() + WINDOW_HOURS * 60 * 60_000);
  return {
    withinWindow: expires.getTime() > Date.now(),
    lastCustomerMessageAt: last,
    expiresAt: expires.toISOString(),
  };
}

export interface WhatsAppOutboundPayload {
  type: 'text' | 'template' | 'image' | 'video' | 'audio' | 'document' | 'interactive';
  text?: string;
  template?: { name: string; language: string; components?: unknown[] };
  media?: { id?: string; link?: string; caption?: string; filename?: string };
  interactive?: Record<string, unknown>;
  replyTo?: string;
}

async function assertWhatsAppTemplateApproved(
  accountId: string,
  name: string,
  language: string
): Promise<void> {
  const result = await db.execute(sql`
    SELECT status FROM whatsapp_templates
    WHERE account_id = ${accountId} AND name = ${name} AND language = ${language}
    LIMIT 1
  `);
  const found = rows<{ status: string }>(result)[0];
  if (!found || found.status.toUpperCase() !== 'APPROVED') {
    throw appError(
      `Template ${name} (${language}) is not approved in Relay. Sync templates from Meta first.`,
      409,
      'template_not_approved'
    );
  }
}

async function assertWhatsAppConsent(accountId: string, contact: string): Promise<void> {
  const result = await db.execute(sql`
    SELECT status FROM whatsapp_consent
    WHERE account_id = ${accountId} AND contact = ${contact}
    LIMIT 1
  `);
  const found = rows<{ status: string }>(result)[0];
  if (found?.status === 'opted_out') {
    throw appError('This contact opted out of WhatsApp messages.', 409, 'consent_required');
  }
}

export async function createWhatsAppOutboundMessage(input: {
  scope: Scope;
  accountId: string;
  conversationId?: string;
  recipientId?: string;
  payload: WhatsAppOutboundPayload;
  idempotencyKey: string;
}): Promise<{ jobId: string; messageId: string; status: string; conversationId: string; duplicate?: boolean }> {
  const account = await getAccount(input.scope, input.accountId);
  if (account.platform !== 'whatsapp') throw appError('That account is not a WhatsApp account.');
  if (account.status !== 'active') {
    throw appError('This WhatsApp account is not active. Reconnect it in Channels.', 409, 'account_not_connected');
  }

  const payload = input.payload;
  const type = payload.type;
  let text = (payload.text ?? '').trim();

  if (type === 'text') {
    if (!text) throw appError('Message text is required.');
    if (text.length > 4096) throw appError('WhatsApp text must be 4096 characters or fewer.');
  } else if (type === 'template') {
    if (!payload.template?.name || !payload.template?.language) {
      throw appError('A WhatsApp template needs a name and language.');
    }
    await assertWhatsAppTemplateApproved(account.id, payload.template.name, payload.template.language);
  } else if (['image', 'video', 'audio', 'document'].includes(type)) {
    if (!payload.media?.id && !payload.media?.link) {
      throw appError('WhatsApp media needs a Meta media ID or HTTPS link.');
    }
    if (payload.media.link && !/^https:\/\//i.test(payload.media.link)) {
      throw appError('WhatsApp media links must use HTTPS.');
    }
  } else if (type === 'interactive') {
    if (!payload.interactive) throw appError('Interactive WhatsApp messages need a payload.');
  }

  let conversation;
  let recipient;
  if (input.conversationId) {
    conversation = await getConversation(input.scope, input.conversationId);
    if (conversation.accountId !== account.id) {
      throw appError('That conversation does not belong to this account.', 403, 'forbidden');
    }
    recipient = conversation.platformThreadRef;
  } else {
    recipient = normalizeWhatsAppRecipient(input.recipientId);
    const conversationId = await upsertConversation({
      accountId: account.id,
      profileId: account.profileId,
      tenantId: input.scope.tenantId,
      platform: 'whatsapp',
      platformThreadRef: recipient,
      participant: { handle: recipient, platformUserRef: recipient },
      lastMessageAt: new Date().toISOString(),
    });
    conversation = await getConversation(input.scope, conversationId);
  }

  const window = await whatsappConversationWindow(conversation.id);
  if (type !== 'template' && !window.withinWindow) {
    throw appError(
      'Outside WhatsApp’s 24-hour customer service window. Send an approved template instead.',
      409,
      'customer_window_closed'
    );
  }
  await assertWhatsAppConsent(account.id, recipient);

  if (!text) {
    text = type === 'template' ? `[template:${payload.template?.name}]` : `[${type}]`;
  }

  const payloadHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ recipient, payload }))
    .digest('hex');

  const existing = rows<{
    id: string;
    message_id: string;
    payload_hash: string;
    state: string;
  }>(
    await db.execute(sql`
      SELECT id, message_id, payload_hash, state
      FROM whatsapp_outbound_jobs
      WHERE tenant_id = ${input.scope.tenantId} AND client_request_id = ${input.idempotencyKey}
      LIMIT 1
    `)
  )[0];

  if (existing) {
    if (existing.payload_hash !== payloadHash) {
      throw appError('This idempotency key was used for a different message.', 409, 'conflict');
    }
    return {
      jobId: existing.id,
      messageId: existing.message_id,
      status: existing.state,
      conversationId: conversation.id,
      duplicate: true,
    };
  }

  class DuplicateJobError extends Error {}
  let created: { jobId: string; messageId: string } | null = null;

  try {
    // Message + job are created atomically; a race on the unique idempotency key
    // rolls both back so no orphan queued message is left behind.
    created = await db.transaction(async (tx) => {
      const messageResult = await tx.execute(sql`
        INSERT INTO messages
          (conversation_id, account_id, profile_id, tenant_id, direction, status,
           body, body_hash, attachments, idempotency_key, message_type, content,
           reply_to_provider_id, sent_at)
        VALUES
          (${conversation.id}, ${account.id}, ${account.profileId}, ${input.scope.tenantId},
           'outbound', 'queued', ${text}, ${bodyHash(text)},
           ${JSON.stringify([])}::jsonb, ${input.idempotencyKey}, ${type},
           ${JSON.stringify(payload)}::jsonb, ${payload.replyTo ?? null}, now())
        RETURNING id
      `);
      const messageId = rows<{ id: string }>(messageResult)[0]?.id;
      if (!messageId) throw new Error('Could not create WhatsApp message placeholder.');

      const jobResult = await tx.execute(sql`
        INSERT INTO whatsapp_outbound_jobs
          (tenant_id, account_id, conversation_id, message_id, client_request_id,
           payload, payload_hash, state)
        VALUES
          (${input.scope.tenantId}, ${account.id}, ${conversation.id}, ${messageId},
           ${input.idempotencyKey}, ${JSON.stringify({ recipient, ...payload })}::jsonb,
           ${payloadHash}, 'queued')
        ON CONFLICT (tenant_id, client_request_id) DO NOTHING
        RETURNING id
      `);
      const jobId = rows<{ id: string }>(jobResult)[0]?.id;
      if (!jobId) throw new DuplicateJobError();

      await tx.execute(sql`
        UPDATE conversations
        SET last_message_at = GREATEST(last_message_at, now()),
            last_message_preview = ${text},
            updated_at = now()
        WHERE id = ${conversation.id}
      `);

      return { jobId, messageId };
    });
  } catch (error) {
    if (error instanceof DuplicateJobError) {
      const raced = rows<{ id: string; message_id: string; payload_hash: string; state: string }>(
        await db.execute(sql`
          SELECT id, message_id, payload_hash, state
          FROM whatsapp_outbound_jobs
          WHERE tenant_id = ${input.scope.tenantId} AND client_request_id = ${input.idempotencyKey}
          LIMIT 1
        `)
      )[0];
      if (!raced) throw error;
      if (raced.payload_hash !== payloadHash) {
        throw appError('This idempotency key was used for a different message.', 409, 'conflict');
      }
      return {
        jobId: raced.id,
        messageId: raced.message_id,
        status: raced.state,
        conversationId: conversation.id,
        duplicate: true,
      };
    }
    throw error;
  }

  if (!created) throw new Error('Could not create WhatsApp outbound job.');

  await enqueue(QUEUE_NAMES.sendMessage, created.jobId, { jobId: created.jobId });

  return {
    jobId: created.jobId,
    messageId: created.messageId,
    status: 'queued',
    conversationId: conversation.id,
  };
}

export interface ClaimedWhatsAppJob {
  jobId: string;
  accountId: string;
  conversationId: string;
  messageId: string;
  recipient: string;
  payload: WhatsAppOutboundPayload;
  attempts: number;
  tenantId: string;
  profileId: string;
  platformAccountRef: string;
  conversationRef: string;
  accountStatus: string;
}

export async function claimWhatsAppSendJob(jobId: string): Promise<ClaimedWhatsAppJob | null> {
  const result = await db.execute(sql`
    WITH claimed AS (
      SELECT id FROM whatsapp_outbound_jobs
      WHERE id = ${jobId} AND state = 'queued'
        AND (next_attempt_at IS NULL OR next_attempt_at <= now())
      FOR UPDATE SKIP LOCKED
    )
    UPDATE whatsapp_outbound_jobs j
    SET state = 'sending', locked_at = now(), attempts = attempts + 1, updated_at = now()
    FROM claimed
    WHERE j.id = claimed.id
    RETURNING j.id, j.tenant_id, j.account_id, j.conversation_id, j.message_id, j.payload, j.attempts
  `);
  const job = rows<{
    id: string;
    tenant_id: string;
    account_id: string;
    conversation_id: string;
    message_id: string;
    payload: Record<string, unknown>;
    attempts: number;
  }>(result)[0];
  if (!job) return null;

  const meta = rows<{
    profile_id: string;
    platform_account_ref: string;
    platform_thread_ref: string;
    account_status: string;
  }>(
    await db.execute(sql`
      SELECT a.profile_id, a.platform_account_ref, c.platform_thread_ref, a.status AS account_status
      FROM accounts a
      JOIN conversations c ON c.id = ${job.conversation_id}
      WHERE a.id = ${job.account_id}
      LIMIT 1
    `)
  )[0];
  if (!meta) return null;

  const payload = job.payload as unknown as WhatsAppOutboundPayload & { recipient?: string };
  return {
    jobId: job.id,
    accountId: job.account_id,
    conversationId: job.conversation_id,
    messageId: job.message_id,
    recipient: String(payload.recipient ?? meta.platform_thread_ref),
    payload,
    attempts: job.attempts,
    tenantId: job.tenant_id,
    profileId: meta.profile_id,
    platformAccountRef: meta.platform_account_ref,
    conversationRef: meta.platform_thread_ref,
    accountStatus: meta.account_status,
  };
}

async function emitWhatsAppMessageEvent(input: {
  tenantId: string;
  accountId: string;
  conversationId: string;
  messageId: string;
  providerRef: string | null;
  status: string;
  error?: string | null;
}): Promise<void> {
  const meta = rows<{
    body: string | null;
    profile_id: string;
    external_id: string;
  }>(
    await db.execute(sql`
      SELECT m.body, m.profile_id, p.external_id
      FROM messages m
      JOIN profiles p ON p.id = m.profile_id
      WHERE m.id = ${input.messageId}
      LIMIT 1
    `)
  )[0];
  if (!meta) return;

  const eventType =
    input.status === 'sent'
      ? 'message.sent'
      : input.status === 'failed'
        ? 'message.failed'
        : input.status === 'outcome_unknown'
          ? 'message.outcome_unknown'
          : input.status === 'delivered'
            ? 'message.delivered'
            : input.status === 'read'
              ? 'message.read'
              : `message.${input.status}`;

  const base = buildEvent({
    type: eventType,
    tenant: { profileId: meta.profile_id, externalId: meta.external_id },
    channel: { platform: 'whatsapp', accountId: input.accountId },
    thread: { id: input.conversationId, platform: 'whatsapp' },
    message: {
      id: input.messageId,
      ref: input.providerRef,
      direction: 'outbound',
      text: meta.body ?? '',
      status: input.status,
      error: input.error ?? null,
    },
  });

  await fanOut(
    {
      ...base,
      eventId: `evt_whatsapp_${input.accountId}_${
        input.providerRef ?? input.messageId
      }_${input.status}`,
      occurredAt: new Date().toISOString(),
    },
    input.tenantId
  ).catch((error: unknown) => {
    console.error(`[whatsapp] outbound event fan-out failed: ${(error as Error).message}`);
  });
}

export async function completeWhatsAppSendJob(input: {
  jobId: string;
  messageId: string;
  accountId: string;
  providerMessageRef: string;
  providerResponse?: unknown;
}): Promise<void> {
  await db.execute(sql`
    UPDATE whatsapp_outbound_jobs
    SET state = 'accepted', provider_message_ref = ${input.providerMessageRef},
        provider_response = ${JSON.stringify(input.providerResponse ?? {})}::jsonb,
        locked_at = NULL, last_error_code = NULL, last_error = NULL, updated_at = now()
    WHERE id = ${input.jobId}
  `);
  await db.execute(sql`
    UPDATE messages
    SET status = 'sent', platform_message_ref = ${input.providerMessageRef},
        error_code = NULL, error_message = NULL, updated_at = now()
    WHERE id = ${input.messageId}
  `);
  await markWhatsAppSendSuccess(input.accountId);

  const meta = rows<{
    tenant_id: string;
    conversation_id: string;
  }>(
    await db.execute(sql`
      SELECT tenant_id, conversation_id FROM messages WHERE id = ${input.messageId} LIMIT 1
    `)
  )[0];
  if (meta) {
    await emitWhatsAppMessageEvent({
      tenantId: meta.tenant_id,
      accountId: input.accountId,
      conversationId: meta.conversation_id,
      messageId: input.messageId,
      providerRef: input.providerMessageRef,
      status: 'sent',
    });
  }
}

export async function failWhatsAppSendJob(input: {
  jobId: string;
  messageId: string;
  accountId: string;
  state: 'failed' | 'outcome_unknown';
  code: string;
  message: string;
}): Promise<void> {
  await db.execute(sql`
    UPDATE whatsapp_outbound_jobs
    SET state = ${input.state}, last_error_code = ${input.code},
        last_error = ${input.message}, locked_at = NULL, updated_at = now()
    WHERE id = ${input.jobId}
  `);
  await db.execute(sql`
    UPDATE messages
    SET status = ${input.state}, error_code = ${input.code},
        error_message = ${input.message}, updated_at = now()
    WHERE id = ${input.messageId}
  `);
  await markWhatsAppError(input.accountId, input.code, input.message);

  const meta = rows<{
    tenant_id: string;
    conversation_id: string;
  }>(
    await db.execute(sql`
      SELECT tenant_id, conversation_id FROM messages WHERE id = ${input.messageId} LIMIT 1
    `)
  )[0];
  if (meta) {
    await emitWhatsAppMessageEvent({
      tenantId: meta.tenant_id,
      accountId: input.accountId,
      conversationId: meta.conversation_id,
      messageId: input.messageId,
      providerRef: null,
      status: input.state === 'outcome_unknown' ? 'outcome_unknown' : 'failed',
      error: input.message,
    });
  }
}

export async function sweepWhatsAppQueuedJobs(limit = 20): Promise<number> {
  const result = await db.execute(sql`
    SELECT id FROM whatsapp_outbound_jobs
    WHERE state = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= now())
    ORDER BY created_at
    LIMIT ${limit}
  `);
  const jobs = rows<{ id: string }>(result);
  for (const job of jobs) {
    await enqueue(QUEUE_NAMES.sendMessage, job.id, { jobId: job.id }, { retry: true });
  }
  return jobs.length;
}

// ───────────────────────────── statuses ─────────────────────────────

const STATUS_RANK: Record<string, number> = {
  queued: 0,
  outcome_unknown: 0.5,
  accepted: 1,
  sent: 2,
  delivered: 3,
  read: 4,
};

export async function recordWhatsAppStatus(input: {
  tenantId: string;
  accountId: string;
  conversationId?: string | null;
  providerMessageId: string;
  providerStatus: string;
  mappedStatus: MessageStatus;
  providerTimestamp: string;
  error?: string | null;
  errorCode?: string | null;
  eventKey: string;
}): Promise<void> {
  const inserted = rows<{ id: string }>(
    await db.execute(sql`
      INSERT INTO message_status_history
        (tenant_id, account_id, conversation_id, provider_message_id, status,
         provider_timestamp, error, event_key)
      VALUES
        (${input.tenantId}, ${input.accountId}, ${input.conversationId ?? null},
         ${input.providerMessageId}, ${input.providerStatus},
         ${input.providerTimestamp}::timestamptz,
         ${JSON.stringify(
           input.error || input.errorCode
             ? { message: input.error ?? null, code: input.errorCode ?? null }
             : null
         )}::jsonb,
         ${input.eventKey})
      ON CONFLICT (event_key) DO NOTHING
      RETURNING id
    `)
  )[0];
  if (!inserted) return;

  const message = rows<{
    id: string;
    conversation_id: string;
    status: string;
  }>(
    await db.execute(sql`
      SELECT id, conversation_id, status FROM messages
      WHERE account_id = ${input.accountId}
        AND platform_message_ref = ${input.providerMessageId}
      LIMIT 1
    `)
  )[0];
  if (!message) return;

  const next = input.mappedStatus;
  if (next === 'unknown') return;

  const currentRank = STATUS_RANK[message.status] ?? 0;
  const nextRank = STATUS_RANK[next] ?? 0;
  const failureAllowed = next === 'failed' && !['delivered', 'read'].includes(message.status);
  const forward = nextRank > currentRank;

  if (forward || failureAllowed) {
    await db.execute(sql`
      UPDATE messages
      SET status = ${next},
          delivered_at = CASE WHEN ${next} = 'delivered' THEN now() ELSE delivered_at END,
          read_at = CASE WHEN ${next} = 'read' THEN now() ELSE read_at END,
          error_message = CASE WHEN ${next} = 'failed' THEN ${input.error ?? null} ELSE error_message END,
          error_code = CASE WHEN ${next} = 'failed' THEN ${input.errorCode ?? null} ELSE error_code END,
          updated_at = now()
      WHERE id = ${message.id}
    `);

    await emitWhatsAppMessageEvent({
      tenantId: input.tenantId,
      accountId: input.accountId,
      conversationId: message.conversation_id,
      messageId: message.id,
      providerRef: input.providerMessageId,
      status: next,
      error: input.error ?? null,
    });
  }

  // Keep the send job's state aligned with the latest provider status.
  await db.execute(sql`
    UPDATE whatsapp_outbound_jobs
    SET state = CASE WHEN ${next} IN ('delivered', 'read') THEN 'delivered' ELSE state END,
        updated_at = now()
    WHERE account_id = ${input.accountId}
      AND provider_message_ref = ${input.providerMessageId}
  `);
}

export async function recordWhatsAppConsent(
  tenantId: string,
  accountId: string,
  contact: string,
  text: string
): Promise<void> {
  const normalized = text.trim().toLowerCase();
  if (!normalized) return;
  const optOut = /^(stop|unsubscribe|opt out|opt-out|cancel)$/i.test(normalized);
  const optIn = /^(start|yes|subscribe|opt in|opt-in)$/i.test(normalized);

  await db.execute(sql`
    INSERT INTO whatsapp_consent (tenant_id, account_id, contact, status, source, updated_at)
    VALUES (${tenantId}, ${accountId}, ${contact},
            ${optOut ? 'opted_out' : 'opted_in'}, 'inbound', now())
    ON CONFLICT (account_id, contact) DO UPDATE SET
      status = CASE
        WHEN ${optOut} THEN 'opted_out'
        WHEN ${optIn} THEN 'opted_in'
        WHEN whatsapp_consent.status = 'opted_out' THEN 'opted_out'
        ELSE 'opted_in' END,
      source = 'inbound',
      revoked_at = CASE WHEN ${optOut} THEN now() ELSE NULL END,
      updated_at = now()
  `);
}

export async function recordWhatsAppMediaMetadata(input: {
  tenantId: string;
  accountId: string;
  messageId?: string | null;
  direction: 'inbound' | 'outbound';
  providerMediaId: string;
  mimeType?: string | null;
  bytes?: number | null;
}): Promise<void> {
  await db.execute(sql`
    INSERT INTO whatsapp_media
      (tenant_id, account_id, message_id, direction, provider_media_id, mime_type, bytes)
    VALUES (${input.tenantId}, ${input.accountId}, ${input.messageId ?? null},
            ${input.direction}, ${input.providerMediaId}, ${input.mimeType ?? null},
            ${input.bytes ?? null})
    ON CONFLICT (account_id, provider_media_id) DO UPDATE SET
      message_id = COALESCE(EXCLUDED.message_id, whatsapp_media.message_id),
      updated_at = now()
  `);
}

// ───────────────────────────── templates ─────────────────────────────

export async function saveWhatsAppTemplates(
  scope: Scope,
  accountId: string,
  items: Array<{
    providerTemplateId?: string;
    name: string;
    language: string;
    category?: string;
    status: string;
    components?: unknown[];
  }>
): Promise<number> {
  const account = await getAccount(scope, accountId);
  if (account.platform !== 'whatsapp') throw appError('Not a WhatsApp account.');
  const meta = rows<{ waba_id: string }>(
    await db.execute(sql`
      SELECT waba_id FROM whatsapp_accounts WHERE account_id = ${accountId} LIMIT 1
    `)
  )[0];
  if (!meta) throw new NotFoundError('WhatsApp account configuration not found.');

  for (const item of items) {
    await db.execute(sql`
      INSERT INTO whatsapp_templates
        (tenant_id, account_id, waba_id, provider_template_id, name, language,
         category, status, components, synced_at, updated_at)
      VALUES
        (${scope.tenantId}, ${accountId}, ${meta.waba_id}, ${item.providerTemplateId ?? null},
         ${item.name}, ${item.language}, ${item.category ?? null},
         ${item.status.toUpperCase()}, ${JSON.stringify(item.components ?? [])}::jsonb,
         now(), now())
      ON CONFLICT (account_id, name, language) DO UPDATE SET
        provider_template_id = EXCLUDED.provider_template_id,
        category = EXCLUDED.category,
        status = EXCLUDED.status,
        components = EXCLUDED.components,
        synced_at = now(),
        updated_at = now()
    `);
  }
  return items.length;
}

export async function listWhatsAppTemplates(
  scope: Scope,
  accountId: string
): Promise<
  Array<{
    name: string;
    language: string;
    category: string | null;
    status: string;
    components: unknown[];
    syncedAt: string;
  }>
> {
  const account = await getAccount(scope, accountId);
  if (account.platform !== 'whatsapp') throw appError('Not a WhatsApp account.');
  const result = await db.execute(sql`
    SELECT name, language, category, status, components, synced_at
    FROM whatsapp_templates
    WHERE tenant_id = ${scope.tenantId} AND account_id = ${accountId}
    ORDER BY name, language
  `);
  return rows<{
    name: string;
    language: string;
    category: string | null;
    status: string;
    components: unknown[];
    synced_at: string;
  }>(result).map((row) => ({
    name: row.name,
    language: row.language,
    category: row.category,
    status: row.status,
    components: row.components ?? [],
    syncedAt: row.synced_at,
  }));
}

export async function readWhatsAppCredential(accountId: string) {
  return readCredential(accountId);
}

export type { Attachment };
