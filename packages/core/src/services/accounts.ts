import { sql } from 'drizzle-orm';
import { db, row, rows , textArray } from '../db/client';
import {
  sealCredential,
  openCredential,
  open,
  telegramContext,
  imessageContext,
  type ProviderCredential,
} from '../security/vault';
import type { Scope } from './scope';
import { assertProfile } from './scope';
import { ConflictError, NotFoundError } from './profiles';

/**
 * Connected channel accounts. The credential itself never leaves the vault:
 * callers get an account, and the adapter gets a credential read through here.
 */

export interface Account {
  id: string;
  profileId: string;
  tenantId: string;
  platform: string;
  platformAccountRef: string;
  displayName: string | null;
  username: string | null;
  status: string;
  canPost: boolean;
  canFetch: boolean;
  tokenValid: boolean;
  needsReconnect: boolean;
  issues: string[];
  capabilities: Record<string, unknown>;
  connectedAt: string;
  webhookVerifiedAt: string | null;
}

interface AccountRow {
  id: string;
  profile_id: string;
  tenant_id: string;
  platform: string;
  platform_account_ref: string;
  display_name: string | null;
  username: string | null;
  status: string;
  can_post: boolean;
  can_fetch: boolean;
  token_valid: boolean;
  needs_reconnect: boolean;
  issues: string[];
  capabilities: Record<string, unknown>;
  connected_at: string;
  webhook_verified_at: string | null;
}

function toAccount(r: AccountRow): Account {
  return {
    id: r.id,
    profileId: r.profile_id,
    tenantId: r.tenant_id,
    platform: r.platform,
    platformAccountRef: r.platform_account_ref,
    displayName: r.display_name,
    username: r.username,
    status: r.status,
    canPost: r.can_post,
    canFetch: r.can_fetch,
    tokenValid: r.token_valid,
    needsReconnect: r.needs_reconnect,
    issues: r.issues ?? [],
    capabilities: r.capabilities ?? {},
    connectedAt: r.connected_at,
    webhookVerifiedAt: r.webhook_verified_at ?? null,
  };
}

const SELECT_COLUMNS = sql`
  id, profile_id, tenant_id, platform, platform_account_ref, display_name, username,
  status, can_post, can_fetch, token_valid, needs_reconnect, issues, capabilities, connected_at,
  webhook_verified_at
`;

export async function upsertAccount(input: {
  profileId: string;
  tenantId: string;
  platform: string;
  platformAccountRef: string;
  displayName?: string | null;
  username?: string | null;
  status?: string;
  capabilities?: Record<string, unknown>;
  credential?: ProviderCredential;
}): Promise<Account> {
  const status = input.status ?? 'active';
  const result = await db.execute(sql`
    INSERT INTO accounts
      (profile_id, tenant_id, platform, platform_account_ref, display_name, username,
       status, can_post, can_fetch, token_valid, needs_reconnect, capabilities)
    VALUES
      (${input.profileId}, ${input.tenantId}, ${input.platform}, ${input.platformAccountRef},
       ${input.displayName ?? null}, ${input.username ?? null},
       ${status}, ${status === 'active'}, ${status === 'active'}, ${status === 'active'},
       ${status === 'needs_reconnect'}, ${JSON.stringify(input.capabilities ?? {})}::jsonb)
    ON CONFLICT (platform, platform_account_ref) DO UPDATE SET
      profile_id  = EXCLUDED.profile_id,
      tenant_id   = EXCLUDED.tenant_id,
      display_name = COALESCE(EXCLUDED.display_name, accounts.display_name),
      username    = COALESCE(EXCLUDED.username, accounts.username),
      status      = EXCLUDED.status,
      needs_reconnect = EXCLUDED.needs_reconnect,
      capabilities = EXCLUDED.capabilities,
      updated_at  = now()
    RETURNING ${SELECT_COLUMNS}
  `);

  const account = toAccount(row<AccountRow>(result));

  if (input.credential) await storeCredential(account.id, input.credential);

  return account;
}

/**
 * Move a pending connection onto a chosen destination (Slack channel, Discord
 * channel). The credential stays on the same row, so no secret is re-sealed.
 */
export async function setAccountDestination(
  accountId: string,
  input: {
    platformAccountRef: string;
    displayName?: string | null;
    username?: string | null;
    status?: string;
  }
): Promise<Account> {
  const status = input.status ?? 'active';

  // A previous connect attempt can leave a second `pending` row for the same
  // destination. It has no history, so drop it before taking the ref.
  await db.execute(sql`
    DELETE FROM accounts d
    USING accounts a
    WHERE a.id = ${accountId}
      AND d.id <> a.id
      AND d.tenant_id = a.tenant_id
      AND d.profile_id = a.profile_id
      AND d.platform = a.platform
      AND d.platform_account_ref = ${input.platformAccountRef}
      AND d.status = 'pending'
  `);

  const result = await db.execute(sql`
    UPDATE accounts
    SET platform_account_ref = ${input.platformAccountRef},
        display_name = COALESCE(${input.displayName ?? null}, display_name),
        username = COALESCE(${input.username ?? null}, username),
        status = ${status},
        can_post = ${status === 'active'},
        can_fetch = ${status === 'active'},
        needs_reconnect = ${status === 'needs_reconnect'},
        updated_at = now()
    WHERE id = ${accountId}
    RETURNING ${SELECT_COLUMNS}
  `);

  return toAccount(row<AccountRow>(result));
}

/**
 * Find an existing account for a workspace/guild by its `prefix:…` ref.
 * Reconnecting reuses this row instead of creating a duplicate that would
 * collide on (platform, platform_account_ref).
 */
export async function findAccountByPlatformRef(
  platform: string,
  platformAccountRef: string
): Promise<Account | null> {
  const result = await db.execute(sql`
    SELECT ${SELECT_COLUMNS}
    FROM accounts
    WHERE platform = ${platform} AND platform_account_ref = ${platformAccountRef}
    LIMIT 1
  `);
  const found = rows<AccountRow>(result)[0];
  return found ? toAccount(found) : null;
}

export async function findAccountByPrefix(
  tenantId: string,
  profileId: string,
  platform: string,
  prefix: string
): Promise<Account | null> {
  const result = await db.execute(sql`
    SELECT ${SELECT_COLUMNS}
    FROM accounts
    WHERE tenant_id = ${tenantId} AND profile_id = ${profileId}
      AND platform = ${platform}
      AND platform_account_ref LIKE ${`${prefix}%`}
    ORDER BY updated_at DESC
    LIMIT 1
  `);

  const found = rows<AccountRow>(result)[0];
  return found ? toAccount(found) : null;
}

/**
 * The first enabled Telegram destination for a bot account. Publishing targets
 * an account (a bot), but Telegram needs a chat, which lives in destinations.
 */
export async function firstTelegramDestination(accountId: string): Promise<string | null> {
  const result = await db.execute(sql`
    SELECT d.chat_id
    FROM accounts a
    JOIN telegram_connections tc
      ON tc.bot_id = a.platform_account_ref AND tc.tenant_id = a.tenant_id
    JOIN telegram_destinations d
      ON d.connection_id = tc.id AND d.tenant_id = a.tenant_id
    WHERE a.id = ${accountId} AND a.platform = 'telegram' AND d.enabled = true
    LIMIT 1
  `);
  return rows<{ chat_id: string }>(result)[0]?.chat_id ?? null;
}

export async function storeCredential(
  accountId: string,
  credential: ProviderCredential
): Promise<void> {
  const sealed = sealCredential(credential);

  await db.execute(sql`
    INSERT INTO credentials (account_id, kind, ciphertext, nonce, tag, key_ref,
                             scopes, expires_at, rotated_at)
    VALUES (${accountId}, 'oauth_token',
            ${sealed.ciphertext}, ${sealed.nonce}, ${sealed.tag}, ${sealed.keyRef},
            ${null}, ${credential.expiresAt ?? null}, now())
    ON CONFLICT (account_id, kind) DO UPDATE SET
      ciphertext = EXCLUDED.ciphertext,
      nonce      = EXCLUDED.nonce,
      tag        = EXCLUDED.tag,
      expires_at = EXCLUDED.expires_at,
      rotated_at = now()
  `);
}

/** The only read path for a plaintext credential, used by adapters and health checks. */
export async function readCredential(accountId: string): Promise<ProviderCredential> {
  const result = await db.execute(sql`
    SELECT ciphertext, nonce, tag, key_ref
    FROM credentials WHERE account_id = ${accountId} AND kind = 'oauth_token'
    LIMIT 1
  `);

  // `row()` throws on empty, but a missing credential row is expected for a
  // bot account, so read the array directly and fall through instead.
  const stored = rows<Record<string, string | Buffer>>(result)[0];

  if (stored) {
    return openCredential({
      ciphertext: Buffer.from(stored.ciphertext as Buffer),
      nonce: Buffer.from(stored.nonce as Buffer),
      tag: Buffer.from(stored.tag as Buffer),
      keyRef: String(stored.key_ref),
    });
  }

  // A bot account is provisioned from an inbound message and has no credential
  // row of its own: the token lives with the connection. Reading it here keeps
  // one copy of the secret rather than duplicating it into `credentials`.
  const bot = rows<{
    id: string;
    tenant_id: string;
    token_envelope: unknown;
    platform_account_ref: string;
  }>(
    await db.execute(sql`
      SELECT t.id, t.tenant_id, t.token_envelope, a.platform_account_ref
      FROM accounts a
      JOIN telegram_connections t
        ON t.bot_id = a.platform_account_ref AND t.tenant_id = a.tenant_id
      WHERE a.id = ${accountId}
        AND a.platform = 'telegram'
        AND t.status = 'CONNECTED'
      LIMIT 1
    `)
  )[0];

  if (bot?.token_envelope) {
    const envelope = bot.token_envelope as {
      ciphertext: string;
      iv: string;
      tag: string;
      keyId: string;
    };

    const token = open(
      {
        ciphertext: Buffer.from(envelope.ciphertext, 'base64'),
        nonce: Buffer.from(envelope.iv, 'base64'),
        tag: Buffer.from(envelope.tag, 'base64'),
        keyRef: envelope.keyId,
      },
      telegramContext(bot.tenant_id, bot.id)
    );

    return { token, accountRef: bot.platform_account_ref };
  }

  // The same rule for iMessage: the API key lives on the connection, not in a
  // duplicated credentials row, and the AAD is bound to that connection.
  const imessage = rows<{
    id: string;
    tenant_id: string;
    api_key_envelope: unknown;
    platform_account_ref: string;
  }>(
    await db.execute(sql`
      SELECT t.id, t.tenant_id, t.api_key_envelope, a.platform_account_ref
      FROM accounts a
      JOIN imessage_connections t
        -- iMessage account refs are the connection id, stored as text.
        ON t.id::text = a.platform_account_ref AND t.tenant_id = a.tenant_id
      WHERE a.id = ${accountId}
        AND a.platform = 'imessage'
        AND t.status = 'CONNECTED'
      LIMIT 1
    `)
  )[0];

  if (imessage?.api_key_envelope) {
    const envelope = imessage.api_key_envelope as {
      ciphertext: string;
      iv: string;
      tag: string;
      keyId: string;
    };

    const token = open(
      {
        ciphertext: Buffer.from(envelope.ciphertext, 'base64'),
        nonce: Buffer.from(envelope.iv, 'base64'),
        tag: Buffer.from(envelope.tag, 'base64'),
        keyRef: envelope.keyId,
      },
      imessageContext(imessage.tenant_id, imessage.id)
    );

    return { token, accountRef: imessage.platform_account_ref };
  }

  throw new NotFoundError('This account has no stored credential.');
}

/**
 * OAuth callback support.
 *
 * An OAuth redirect arrives from the browser with no bearer token, so the state
 * is the only thing that identifies the attempt. It is looked up by hash and
 * consumed atomically — a replayed callback must not connect twice.
 */
export interface PendingConnectAttempt {
  id: string;
  profileId: string;
  platform: string;
  options: Record<string, unknown> | null;
  expiresAt: string;
  consumedAt: string | null;
}

export async function findConnectAttemptByState(
  stateHash: string
): Promise<PendingConnectAttempt | null> {
  const found = rows<{
    id: string;
    profile_id: string;
    platform: string;
    options: Record<string, unknown> | null;
    expires_at: string;
    consumed_at: string | null;
  }>(
    await db.execute(sql`
      SELECT id, profile_id, platform, options, expires_at, consumed_at
      FROM connection_attempts
      WHERE state_token = ${stateHash}
      ORDER BY created_at DESC
      LIMIT 1
    `)
  )[0];

  if (!found) return null;

  return {
    id: found.id,
    profileId: found.profile_id,
    platform: found.platform,
    options: found.options ?? null,
    expiresAt: found.expires_at,
    consumedAt: found.consumed_at,
  };
}

/** Single-use guard: the WHERE clause is the race, not a read-then-write. */
export async function consumeConnectAttempt(id: string): Promise<boolean> {
  const updated = rows<{ id: string }>(
    await db.execute(sql`
      UPDATE connection_attempts
      SET consumed_at = now()
      WHERE id = ${id} AND consumed_at IS NULL
      RETURNING id
    `)
  );

  return updated.length > 0;
}

/** The tenant that owns a profile, for callbacks that carry no scope. */
export async function tenantForProfile(profileId: string): Promise<string | null> {
  const found = rows<{ tenant_id: string }>(
    await db.execute(sql`
      SELECT tenant_id FROM profiles
      WHERE id = ${profileId} AND deleted_at IS NULL
      LIMIT 1
    `)
  )[0];

  return found?.tenant_id ?? null;
}

export async function listAccounts(scope: Scope, profileId: string): Promise<Account[]> {
  assertProfile(scope, profileId);

  const result = await db.execute(sql`
    SELECT ${SELECT_COLUMNS}
    FROM accounts
    WHERE profile_id = ${profileId} AND tenant_id = ${scope.tenantId}
    ORDER BY platform, username
  `);

  return rows<AccountRow>(result).map(toAccount);
}

export async function getAccount(scope: Scope, accountId: string): Promise<Account> {
  const result = await db.execute(sql`
    SELECT ${SELECT_COLUMNS}
    FROM accounts
    WHERE id = ${accountId} AND tenant_id = ${scope.tenantId}
    LIMIT 1
  `);

  const found = rows<AccountRow>(result)[0];
  if (!found) throw new NotFoundError('Account not found.');

  const account = toAccount(found);
  assertProfile(scope, account.profileId);
  return account;
}

export async function setAccountHealth(
  accountId: string,
  input: {
    tokenValid: boolean;
    canPost: boolean;
    canFetch: boolean;
    needsReconnect: boolean;
    issues: string[];
  }
): Promise<void> {
  await db.execute(sql`
    UPDATE accounts
    SET token_valid = ${input.tokenValid},
        can_post = ${input.canPost},
        can_fetch = ${input.canFetch},
        needs_reconnect = ${input.needsReconnect},
        issues = ${textArray(input.issues)},
        status = CASE WHEN ${input.needsReconnect} THEN 'needs_reconnect' ELSE status END,
        last_synced_at = now(),
        updated_at = now()
    WHERE id = ${accountId}
  `);
}

export async function markDisconnected(accountId: string): Promise<void> {
  // Cascade deletes the credential: disconnecting must destroy the secret.
  await db.execute(sql`
    UPDATE accounts
    SET status = 'disconnected', needs_reconnect = false, token_valid = false,
        can_post = false, can_fetch = false, disconnected_at = now(), updated_at = now()
    WHERE id = ${accountId}
  `);
  await db.execute(sql`DELETE FROM credentials WHERE account_id = ${accountId}`);
}

/**
 * A directory sweep: any stored account absent from the provider list is
 * flagged for reconnect rather than deleted, because a transient provider
 * failure must not force re-onboarding.
 */
export async function reconcileDirectory(
  scope: Scope,
  profileId: string,
  seen: string[]
): Promise<{ markedInactive: number }> {
  assertProfile(scope, profileId);

  const result = await db.execute(sql`
    UPDATE accounts
    SET status = 'needs_reconnect', needs_reconnect = true, updated_at = now()
    WHERE profile_id = ${profileId}
      AND tenant_id = ${scope.tenantId}
      AND status = 'active'
      AND id::text NOT IN (${sql.join(seen.map((id) => sql`${id}`), sql`, `)})
    RETURNING id
  `);

  return { markedInactive: rows<unknown>(result).length };
}

export async function recordConnectAttempt(input: {
  profileId: string;
  platform: string;
  state: string;
  instructions?: unknown;
  options?: unknown;
  codeHash?: string | null;
  stateToken?: string | null;
  expiresAt: Date;
}): Promise<string> {
  const result = await db.execute(sql`
    INSERT INTO connection_attempts
      (profile_id, platform, state, instructions, options, code_hash, state_token, expires_at)
    VALUES (${input.profileId}, ${input.platform}, ${input.state},
            ${input.instructions ? JSON.stringify(input.instructions) : null}::jsonb,
            ${input.options ? JSON.stringify(input.options) : null}::jsonb,
            ${input.codeHash ?? null}, ${input.stateToken ?? null}, ${input.expiresAt})
    RETURNING id
  `);
  return row<{ id: string }>(result).id;
}

export async function completeConnectAttempt(
  attemptId: string,
  accountId: string
): Promise<void> {
  await db.execute(sql`
    UPDATE connection_attempts
    SET state = 'connected', result_account_id = ${accountId}, completed_at = now()
    WHERE id = ${attemptId}
  `);
}

export async function failConnectAttempt(
  attemptId: string,
  code: string,
  message: string
): Promise<void> {
  await db.execute(sql`
    UPDATE connection_attempts
    SET state = 'failed', error_code = ${code}, error_message = ${message}, completed_at = now()
    WHERE id = ${attemptId}
  `);
}

export async function getConnectAttempt(
  scope: Scope,
  attemptId: string
): Promise<Record<string, unknown>> {
  const result = await db.execute(sql`
    SELECT a.id, a.profile_id, a.platform, a.state, a.instructions, a.options,
           a.result_account_id, a.expires_at, a.completed_at, a.error_code, a.error_message
    FROM connection_attempts a
    JOIN profiles p ON p.id = a.profile_id
    WHERE a.id = ${attemptId} AND p.tenant_id = ${scope.tenantId}
    LIMIT 1
  `);

  const found = row<Record<string, unknown>>(result);
  if (!found) throw new NotFoundError('Connection attempt not found.');
  return found;
}

/** Refuses an account that does not belong to this profile before any dispatch. */
export async function assertAccountsOwned(
  scope: Scope,
  profileId: string,
  accountIds: string[]
): Promise<Account[]> {
  const owned = await listAccounts(scope, profileId);
  const byId = new Map(owned.map((a) => [a.id, a]));

  const selected: Account[] = [];
  for (const id of accountIds) {
    const account = byId.get(id);
    if (!account) {
      throw new ConflictError('One or more accounts do not belong to this profile.', {
        accountId: id,
      });
    }
    selected.push(account);
  }
  return selected;
}
