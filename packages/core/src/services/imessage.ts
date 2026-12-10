import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, rows } from '../db/client';
import { publicBaseUrl } from '../config';
import { imessageContext, open, seal } from '../security/vault';
import { upsertAccount } from './accounts';
import { buildEvent, fanOut } from './outbound';
import { updateMessageStatus } from './inbox';
import { ImessageError, loopMessageApi, type LoopMessageApi } from './imessage-provider';
import type { Scope } from './scope';
import { assertTenant } from './scope';

// Re-exported so callers have one import for the channel and its error type.
export { ImessageError };

/**
 * iMessage connector.
 *
 * Mirrors the Telegram connector's shape but not its assumptions: there is no
 * bot handshake, no getUpdates pull, and the webhook secret is chosen by the
 * operator because LoopMessage must be configured with the same value.
 */

export type ImessageConnectionStatus = 'CONNECTED' | 'INVALID' | 'DISCONNECTED';
export type ImessageWebhookStatus = 'NOT_CONFIGURED' | 'ACTIVE' | 'ERROR';

export interface ImessageConnection {
  id: string;
  tenantId: string;
  displayName: string | null;
  status: ImessageConnectionStatus;
  webhookStatus: ImessageWebhookStatus;
  lastValidatedAt: string | null;
  /** Why the last webhook was rejected, when it was. Never a secret. */
  lastError: string | null;
  createdAt: string;
}

export interface ImessageContact {
  id: string;
  connectionId: string;
  contact: string;
  displayName: string | null;
  enabled: boolean;
  lastSeenAt: string;
}

interface ConnectionRow {
  id: string;
  tenant_id: string;
  display_name: string | null;
  status: ImessageConnectionStatus;
  webhook_status: ImessageWebhookStatus;
  last_validated_at: string | null;
  last_error: string | null;
  created_at: string;
  webhook_secret_hash?: string | null;
  api_key_envelope?: unknown;
}

const CONNECTION_COLUMNS = sql`
  id, tenant_id, display_name, status, webhook_status,
  last_validated_at, last_error, created_at
`;

function toConnection(row: ConnectionRow): ImessageConnection {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    displayName: row.display_name,
    status: row.status,
    webhookStatus: row.webhook_status,
    lastValidatedAt: row.last_validated_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

function toContact(row: Record<string, unknown>): ImessageContact {
  return {
    id: String(row.id),
    connectionId: String(row.connection_id),
    contact: String(row.contact),
    displayName: (row.display_name as string | null) ?? null,
    enabled: Boolean(row.enabled),
    lastSeenAt: String(row.last_seen_at),
  };
}

async function ownedConnection(scope: Scope, connectionId: string): Promise<ConnectionRow> {
  const found = rows<ConnectionRow>(
    await db.execute(sql`
      SELECT ${CONNECTION_COLUMNS}, webhook_secret_hash, api_key_envelope
      FROM imessage_connections
      WHERE id = ${connectionId} AND tenant_id = ${scope.tenantId}
      LIMIT 1
    `)
  )[0];

  // 404, never 403: a foreign id must not confirm it exists.
  if (!found) throw new ImessageError('NOT_FOUND', 404, 'Connection not found.');
  assertTenant(scope, found.tenant_id);
  return found;
}

/**
 * The webhook URL to paste into LoopMessage.
 *
 * It carries the connection id, never the secret: the secret travels in the
 * Authorization header, which LoopMessage sends on every call.
 */
export function imessageWebhookUrl(connectionId: string): string {
  // Resolved per call: a quick tunnel's hostname changes without a restart.
  return `${publicBaseUrl()}/api/webhooks/imessage/${connectionId}`;
}

export async function connectImessage(
  scope: Scope,
  input: { apiKey: string; webhookSecret: string; displayName?: string }
): Promise<ImessageConnection> {
  const apiKey = input.apiKey.trim();
  const webhookSecret = input.webhookSecret.trim();

  if (apiKey.length < 8 || /\s/.test(apiKey)) {
    throw new ImessageError(
      'INVALID_INPUT',
      400,
      'That does not look like a LoopMessage API key.'
    );
  }

  // The same value must be configured in the provider dashboard, so a short one
  // is a weak shared secret rather than an internal detail.
  if (webhookSecret.length < 32) {
    throw new ImessageError(
      'INVALID_INPUT',
      400,
      'The webhook secret must be at least 32 characters.'
    );
  }

  const connectionId = crypto.randomUUID();
  const sealed = seal(apiKey, imessageContext(scope.tenantId, connectionId));
  const secretHash = crypto.createHash('sha256').update(webhookSecret).digest('hex');

  const created = rows<ConnectionRow>(
    await db.execute(sql`
      INSERT INTO imessage_connections
        (id, tenant_id, display_name, api_key_envelope, webhook_secret_hash, status, webhook_status)
      VALUES (${connectionId}, ${scope.tenantId}, ${input.displayName?.trim() || null},
              ${JSON.stringify({
                ciphertext: sealed.ciphertext.toString('base64'),
                iv: sealed.nonce.toString('base64'),
                tag: sealed.tag.toString('base64'),
                keyId: sealed.keyRef,
              })}::jsonb,
              ${secretHash}, 'CONNECTED', 'NOT_CONFIGURED')
      RETURNING ${CONNECTION_COLUMNS}
    `)
  )[0]!;

  return toConnection(created);
}

export async function listImessageConnections(
  scope: Scope,
  options: { includeDisconnected?: boolean } = {}
): Promise<ImessageConnection[]> {
  const result = await db.execute(sql`
    SELECT ${CONNECTION_COLUMNS}
    FROM imessage_connections
    WHERE tenant_id = ${scope.tenantId}
      ${options.includeDisconnected ? sql`` : sql`AND status <> 'DISCONNECTED'`}
    ORDER BY created_at DESC
  `);
  return rows<ConnectionRow>(result).map(toConnection);
}

/** Revoke locally. The provider has nothing to unregister in the sandbox. */
export async function disconnectImessage(scope: Scope, connectionId: string): Promise<void> {
  const row = await ownedConnection(scope, connectionId);

  await db.execute(sql`
    UPDATE imessage_contacts SET enabled = false
    WHERE connection_id = ${row.id} AND tenant_id = ${scope.tenantId}
  `);

  await db.execute(sql`
    UPDATE imessage_connections
    SET status = 'DISCONNECTED',
        api_key_envelope = NULL,
        webhook_secret_hash = NULL,
        last_error = NULL,
        updated_at = now()
    WHERE id = ${row.id}
  `);
}

export async function listImessageContacts(
  scope: Scope,
  connectionId: string
): Promise<ImessageContact[]> {
  await ownedConnection(scope, connectionId);

  const result = await db.execute(sql`
    SELECT id, connection_id, contact, display_name, enabled, last_seen_at
    FROM imessage_contacts
    WHERE connection_id = ${connectionId} AND tenant_id = ${scope.tenantId}
    ORDER BY last_seen_at DESC
  `);

  return rows<Record<string, unknown>>(result).map(toContact);
}

/**
 * Add a contact by hand.
 *
 * Enabled, unlike a discovered one: the operator typing the address is the
 * explicit act that a discovery is not.
 */
export async function addImessageContact(
  scope: Scope,
  connectionId: string,
  input: { contact: string; displayName?: string }
): Promise<ImessageContact> {
  const row = await ownedConnection(scope, connectionId);
  const contact = input.contact.trim();

  if (!contact || /\s/.test(contact)) {
    throw new ImessageError('INVALID_INPUT', 400, 'Enter an email address or phone number.');
  }

  const saved = rows<Record<string, unknown>>(
    await db.execute(sql`
      INSERT INTO imessage_contacts (connection_id, tenant_id, contact, display_name, enabled)
      VALUES (${row.id}, ${scope.tenantId}, ${contact}, ${input.displayName?.trim() || null}, true)
      ON CONFLICT (connection_id, contact) DO UPDATE
        SET enabled = true,
            display_name = COALESCE(EXCLUDED.display_name, imessage_contacts.display_name)
      RETURNING id, connection_id, contact, display_name, enabled, last_seen_at
    `)
  )[0]!;

  return toContact(saved);
}

export async function setImessageContactEnabled(
  scope: Scope,
  connectionId: string,
  contactId: string,
  enabled: boolean
): Promise<void> {
  const row = await ownedConnection(scope, connectionId);

  const updated = rows<{ id: string }>(
    await db.execute(sql`
      UPDATE imessage_contacts SET enabled = ${enabled}
      WHERE id = ${contactId} AND connection_id = ${row.id} AND tenant_id = ${scope.tenantId}
      RETURNING id
    `)
  );

  if (updated.length === 0) throw new ImessageError('NOT_FOUND', 404, 'Contact not found.');
}

/** Decrypt the API key at the last moment; it never leaves this call. */
async function apiKeyFor(row: ConnectionRow): Promise<string> {
  if (!row.api_key_envelope) {
    throw new ImessageError('DISCONNECTED', 409, 'This connection has no credential.');
  }

  const envelope = row.api_key_envelope as {
    ciphertext: string;
    iv: string;
    tag: string;
    keyId: string;
  };

  try {
    return open(
      {
        ciphertext: Buffer.from(envelope.ciphertext, 'base64'),
        nonce: Buffer.from(envelope.iv, 'base64'),
        tag: Buffer.from(envelope.tag, 'base64'),
        keyRef: envelope.keyId,
      },
      imessageContext(row.tenant_id, row.id)
    );
  } catch {
    throw new ImessageError(
      'CREDENTIAL_UNREADABLE',
      500,
      'The stored API key could not be decrypted. Reconnect the channel.'
    );
  }
}

/** Send one message from the Channels card. */
export async function sendImessageTest(
  scope: Scope,
  connectionId: string,
  contactId: string,
  input: { text: string },
  api: LoopMessageApi = loopMessageApi
): Promise<{ status: 'QUEUED'; providerMessageId: string }> {
  const row = await ownedConnection(scope, connectionId);
  const text = input.text.trim();

  if (!text || text.length > 1000) {
    throw new ImessageError('INVALID_INPUT', 400, 'Text must be 1–1000 characters.');
  }

  const contact = rows<{ contact: string; enabled: boolean }>(
    await db.execute(sql`
      SELECT contact, enabled FROM imessage_contacts
      WHERE id = ${contactId} AND connection_id = ${row.id} AND tenant_id = ${scope.tenantId}
      LIMIT 1
    `)
  )[0];

  if (!contact) throw new ImessageError('NOT_FOUND', 404, 'Contact not found.');
  if (!contact.enabled) {
    throw new ImessageError('CONTACT_DISABLED', 409, 'Enable this contact first.');
  }

  const apiKey = await apiKeyFor(row);

  try {
    const result = await api.sendMessage(apiKey, { contact: contact.contact, text });

    // Record it, so the thread exists in the Inbox and the POC can see it.
    // Without this a test send only reached LoopMessage and left Relay blind.
    await recordImessageOutbound(
      { id: row.id, tenantId: row.tenant_id, displayName: row.display_name },
      { contact: contact.contact, text, ref: result.messageId }
    );

    return { status: 'QUEUED', providerMessageId: result.messageId };
  } catch (error) {
    if (error instanceof ImessageError) {
      if (error.code === 'INVALID_CREDENTIAL') {
        await db.execute(sql`
          UPDATE imessage_connections
          SET status = 'INVALID', last_error = ${error.message}, updated_at = now()
          WHERE id = ${row.id}
        `);
      }
      throw error;
    }
    throw new ImessageError('PROVIDER_UNAVAILABLE', 502, (error as Error).message);
  }
}

// ───────────────────────────── inbound ─────────────────────────────────

export interface ImessageInbound {
  webhookId: string;
  messageId: string;
  contact: string;
  text: string | null;
  displayName: string | null;
  occurredAt: Date;
}

const IMESSAGE_CAPABILITIES = {
  features: { typing: false, readReceipts: false, edit: false, reactions: false },
  rules: { replyWindowHours: 24 },
};

async function profileForTenant(
  tenantId: string
): Promise<{ id: string; externalId: string } | null> {
  const found = rows<{ id: string; external_id: string }>(
    await db.execute(sql`
      SELECT id, external_id FROM profiles
      WHERE tenant_id = ${tenantId} AND deleted_at IS NULL
      ORDER BY created_at ASC
      LIMIT 1
    `)
  )[0];

  return found ? { id: found.id, externalId: found.external_id } : null;
}

interface FiledMessage {
  conversationId: string;
  accountId: string;
  profileId: string;
  externalId: string;
  messageId: string | null;
  inserted: boolean;
}

/**
 * Ensure the account and conversation exist, then insert the message.
 *
 * Both directions go through here, which is what makes a message sent from
 * Relay appear in the Inbox: a "send test" that only called the provider left
 * no trace, so the thread never existed.
 */
async function fileMessage(
  connection: { id: string; tenantId: string; displayName: string | null },
  input: {
    contact: string;
    text: string | null;
    ref: string;
    direction: 'inbound' | 'outbound';
    status: string;
    sentAt: Date;
    senderName: string | null;
    senderRef: string | null;
  },
  options: { bumpUnread?: boolean } = {}
): Promise<FiledMessage> {
  const profile = await profileForTenant(connection.tenantId);

  if (!profile) {
    throw new ImessageError(
      'NO_PROFILE',
      409,
      'This workspace has no profile, so there is nowhere to file the message.'
    );
  }

  const account = await upsertAccount({
    profileId: profile.id,
    tenantId: connection.tenantId,
    platform: 'imessage',
    platformAccountRef: connection.id,
    displayName: connection.displayName ?? 'iMessage',
    status: 'active',
    capabilities: IMESSAGE_CAPABILITIES,
  });

  const preview = (input.text ?? 'Attachment').slice(0, 140);

  const conversation = rows<{ id: string }>(
    await db.execute(sql`
      INSERT INTO conversations
        (tenant_id, profile_id, account_id, platform_thread_ref, participant, status,
         last_message_at, last_message_preview)
      VALUES
        (${connection.tenantId}, ${profile.id}, ${account.id}, ${input.contact},
         ${JSON.stringify({ name: input.contact, handle: input.contact })}::jsonb,
         'open', ${input.sentAt.toISOString()}, ${preview})
      ON CONFLICT (account_id, platform_thread_ref) DO UPDATE SET
        last_message_at = GREATEST(conversations.last_message_at, EXCLUDED.last_message_at),
        updated_at = now()
      RETURNING id
    `)
  )[0];

  if (!conversation) {
    throw new ImessageError('INBOUND_FAILED', 500, 'Could not resolve the conversation.');
  }

  const inserted = rows<{ id: string }>(
    await db.execute(sql`
      INSERT INTO messages
        (conversation_id, account_id, profile_id, tenant_id, platform_message_ref,
         direction, status, body, attachments, sender_ref, sender_name,
         idempotency_key, sent_at)
      VALUES
        (${conversation.id}, ${account.id}, ${profile.id}, ${connection.tenantId},
         ${input.ref}, ${input.direction}, ${input.status}, ${input.text}, '[]'::jsonb,
         ${input.senderRef}, ${input.senderName},
         ${`im:${input.direction}:${connection.id}:${input.ref}`}, ${input.sentAt.toISOString()})
      ON CONFLICT (conversation_id, platform_message_ref) DO NOTHING
      RETURNING id
    `)
  );

  if (inserted.length > 0) {
    // Outbound messages are ours, so they must not inflate the unread badge.
    await db.execute(sql`
      UPDATE conversations
      SET last_message_preview = ${preview},
          unread_count = ${options.bumpUnread ? sql`unread_count + 1` : sql`unread_count`},
          updated_at = now()
      WHERE id = ${conversation.id}
    `);
  }

  return {
    conversationId: conversation.id,
    accountId: account.id,
    profileId: profile.id,
    externalId: profile.externalId,
    messageId: inserted[0]?.id ?? null,
    inserted: inserted.length > 0,
  };
}

/**
 * File an inbound iMessage as a conversation the inbox can list.
 *
 * Same choke point as Telegram: the message insert is deduplicated, so the
 * fan-out fires exactly once per real message.
 */
export async function recordImessageInbound(
  connection: { id: string; tenantId: string; displayName: string | null },
  message: ImessageInbound
): Promise<{ conversationId: string; accountId: string; inserted: boolean }> {
  const filed = await fileMessage(
    connection,
    {
      contact: message.contact,
      text: message.text,
      ref: message.messageId,
      direction: 'inbound',
      status: 'received',
      sentAt: message.occurredAt,
      senderName: message.displayName,
      senderRef: message.contact,
    },
    { bumpUnread: true }
  );

  if (filed.inserted && filed.messageId) {
    await fanOut(
      buildEvent({
        type: 'message.received',
        tenant: { profileId: filed.profileId, externalId: filed.externalId },
        channel: { platform: 'imessage', accountId: filed.accountId },
        thread: { id: filed.conversationId, platform: 'imessage', ref: message.contact },
        message: {
          id: filed.messageId,
          ref: message.messageId,
          direction: 'inbound',
          text: message.text,
          status: 'received',
          senderName: message.displayName,
          sentAt: message.occurredAt.toISOString(),
        },
      }),
      connection.tenantId
    ).catch((error: unknown) => {
      console.error(`[imessage] fan-out failed: ${(error as Error).message}`);
    });
  }

  return {
    conversationId: filed.conversationId,
    accountId: filed.accountId,
    inserted: filed.inserted,
  };
}

/** File a message we sent, so the Inbox reflects it immediately. */
async function recordImessageOutbound(
  connection: { id: string; tenantId: string; displayName: string | null },
  input: { contact: string; text: string; ref: string }
): Promise<FiledMessage> {
  const filed = await fileMessage(connection, {
    contact: input.contact,
    text: input.text,
    ref: input.ref,
    direction: 'outbound',
    status: 'sent',
    sentAt: new Date(),
    senderName: null,
    senderRef: null,
  });

  if (filed.inserted && filed.messageId) {
    await fanOut(
      buildEvent({
        type: 'message.sent',
        tenant: { profileId: filed.profileId, externalId: filed.externalId },
        channel: { platform: 'imessage', accountId: filed.accountId },
        thread: { id: filed.conversationId, platform: 'imessage', ref: input.contact },
        message: {
          id: filed.messageId,
          ref: input.ref,
          direction: 'outbound',
          text: input.text,
          status: 'sent',
        },
      }),
      connection.tenantId
    ).catch((error: unknown) => {
      console.error(`[imessage] fan-out failed: ${(error as Error).message}`);
    });
  }

  return filed;
}

export interface ImessageProbeResult {
  url: string;
  reachable: boolean;
  status: number;
  verdict: string;
}

/**
 * Prove the provider can reach us, without knowing the secret.
 *
 * A deliberately wrong Authorization header must come back `403`. That single
 * status distinguishes "tunnel/route/connection is right, only the secret can
 * still be wrong" from "nothing is listening at this URL" — which is otherwise
 * guesswork when no event ever arrives.
 *
 * The probe body is marked so the pass/fail does not overwrite the connection's
 * real `last_error`.
 */
export async function probeImessageWebhook(
  scope: Scope,
  connectionId: string
): Promise<ImessageProbeResult> {
  const row = await ownedConnection(scope, connectionId);
  const url = imessageWebhookUrl(row.id);

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'relay-reachability-probe' },
      body: JSON.stringify({
        probe: true,
        event: 'probe',
        webhook_id: `probe_${Date.now()}`,
        message_id: 'probe',
        contact: 'probe',
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    return {
      url,
      reachable: false,
      status: 0,
      verdict: `Could not reach ${url}: ${(error as Error).message}. The tunnel is probably down or the URL is stale.`,
    };
  }

  if (response.status === 403) {
    return {
      url,
      reachable: true,
      status: 403,
      verdict:
        'Reachable and the route is correct. Relay rejected the probe’s fake secret as expected — so if real events are missing, the secret configured in LoopMessage differs from the one stored here.',
    };
  }

  if (response.status === 404) {
    return {
      url,
      reachable: true,
      status: 404,
      verdict:
        'The host answered but the connection id was not found. Reconnect the channel and copy the new webhook URL.',
    };
  }

  if (response.status === 200) {
    return {
      url,
      reachable: true,
      status: 200,
      verdict:
        'The probe was accepted, which should not happen with a wrong secret. Check that this URL is not served by something other than Relay.',
    };
  }

  return {
    url,
    reachable: true,
    status: response.status,
    verdict: `Unexpected status ${response.status}. The host is reachable but Relay did not answer for this route.`,
  };
}

/** Constant-time check of the provider's raw Authorization header. */
function validSecret(provided: string | undefined, storedHash: string | null): boolean {
  if (!provided || !storedHash || !/^[a-f0-9]{64}$/i.test(storedHash)) return false;
  const actual = crypto.createHash('sha256').update(provided).digest();
  const expected = Buffer.from(storedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export interface ImessageEventBody {
  event?: string;
  webhook_id?: string;
  message_id?: string;
  contact?: string;
  text?: string;
  error?: string;
  channel?: string;
  created_at?: string | number;
}

/**
 * Accept one provider event.
 *
 * Verify → deduplicate → store → apply → acknowledge. The event is recorded
 * before anything is applied, so a retry is refused by the primary key rather
 * than by timing.
 */
export async function acceptImessageEvent(
  connectionId: string,
  authorization: string | undefined,
  body: unknown
): Promise<{ duplicate: boolean }> {
  const found = rows<ConnectionRow>(
    await db.execute(sql`
      SELECT ${CONNECTION_COLUMNS}, webhook_secret_hash
      FROM imessage_connections WHERE id = ${connectionId} LIMIT 1
    `)
  )[0];

  if (!found || found.status === 'DISCONNECTED') {
    throw new ImessageError('NOT_FOUND', 404, 'Not found.');
  }

  const probe = (body as { probe?: boolean } | null)?.probe === true;

  if (!validSecret(authorization, found.webhook_secret_hash ?? null)) {
    // A rejection that leaves no trace is the hardest thing to debug: the
    // provider says "delivered", Relay has nothing, and nobody knows why. Record
    // the reason on the connection so the card can show it. The value itself is
    // never stored or logged.
    if (!probe) {
      await db.execute(sql`
        UPDATE imessage_connections
        SET webhook_status = 'ERROR',
            last_error = ${`Rejected a webhook at ${new Date().toISOString()} — the Authorization header did not match the stored secret.`},
            updated_at = now()
        WHERE id = ${found.id}
      `);
    }

    throw new ImessageError('FORBIDDEN', 403, 'Forbidden.');
  }

  const payload = body as ImessageEventBody;
  if (!payload || typeof payload !== 'object') {
    throw new ImessageError('INVALID_INPUT', 400, 'Invalid event body.');
  }

  const webhookId = payload.webhook_id;
  if (!webhookId) {
    // A provider calling with a shape we do not recognise must not vanish. The
    // key names are recorded (never the values) so the contract can be matched
    // to what LoopMessage actually sends.
    const keys = Object.keys(payload as Record<string, unknown>).slice(0, 12).join(', ');

    await db.execute(sql`
      UPDATE imessage_connections
      SET webhook_status = 'ERROR',
          last_error = ${`Rejected an event at ${new Date().toISOString()} — no webhook_id. Fields seen: [${keys}]`},
          updated_at = now()
      WHERE id = ${found.id}
    `);

    throw new ImessageError('INVALID_INPUT', 400, 'Event has no webhook id.');
  }

  const stored = rows<{ webhook_id: string }>(
    await db.execute(sql`
      INSERT INTO imessage_events (connection_id, tenant_id, webhook_id, event_type, payload)
      VALUES (${found.id}, ${found.tenant_id}, ${webhookId}, ${payload.event ?? 'unknown'},
              ${JSON.stringify({
                event: payload.event ?? null,
                contact: payload.contact ?? null,
                messageId: payload.message_id ?? null,
                channel: payload.channel ?? null,
              })}::jsonb)
      ON CONFLICT (connection_id, webhook_id) DO NOTHING
      RETURNING webhook_id
    `)
  );

  await db.execute(sql`
    UPDATE imessage_connections
    SET webhook_status = 'ACTIVE', last_validated_at = now(), last_error = NULL, updated_at = now()
    WHERE id = ${found.id}
  `);

  if (stored.length === 0) return { duplicate: true };

  const occurredAt =
    typeof payload.created_at === 'number'
      ? new Date(payload.created_at * 1000)
      : payload.created_at
        ? new Date(payload.created_at)
        : new Date();

  const contact = payload.contact?.trim() || '';

  if (payload.event === 'message_inbound' && payload.message_id && contact) {
    // Discovery only: record the contact, PAUSED.
    await db.execute(sql`
      INSERT INTO imessage_contacts (connection_id, tenant_id, contact, enabled)
      VALUES (${found.id}, ${found.tenant_id}, ${contact}, false)
      ON CONFLICT (connection_id, contact) DO UPDATE SET last_seen_at = now()
    `);

    await recordImessageInbound(
      {
        id: found.id,
        tenantId: found.tenant_id,
        displayName: found.display_name,
      },
      {
        webhookId,
        messageId: String(payload.message_id),
        contact,
        text: payload.text ?? null,
        displayName: null,
        occurredAt,
      }
    );
  }

  if (
    (payload.event === 'message_delivered' || payload.event === 'message_failed') &&
    payload.message_id
  ) {
    // Update the row we already stored for this send; never insert a second.
    const account = rows<{ id: string }>(
      await db.execute(sql`
        SELECT id FROM accounts
        WHERE tenant_id = ${found.tenant_id}
          AND platform = 'imessage'
          AND platform_account_ref = ${found.id}::text
        LIMIT 1
      `)
    )[0];

    if (account) {
      await updateMessageStatus(
        account.id,
        String(payload.message_id),
        payload.event === 'message_delivered' ? 'delivered' : 'failed',
        payload.event === 'message_failed' ? (payload.error ?? 'Provider reported failure') : null
      );
    }
  }

  return { duplicate: false };
}
