import { sql } from 'drizzle-orm';
import { db, rows } from '../db/client';
import { oauthAppContext, open, seal } from '../security/vault';

/**
 * Tenant-owned OAuth applications.
 *
 * An OAuth channel needs one shared client id/secret for the whole workspace,
 * not one per connected account. Storing it here means the operator enters it in
 * the UI — no `.env` edit, no restart — while the secret stays encrypted and is
 * never returned to a client.
 */

export interface OAuthAppView {
  platform: string;
  clientId: string;
  redirectUri: string;
  scopes: string | null;
  configId: string | null;
  loginMode: string | null;
  hasSecret: boolean;
  hasBotToken: boolean;
}

export interface OAuthAppSecret extends OAuthAppView {
  clientSecret: string;
  botToken?: string;
}

function toView(row: Record<string, unknown>): OAuthAppView {
  return {
    platform: String(row.platform),
    clientId: String(row.client_id),
    redirectUri: String(row.redirect_uri),
    scopes: (row.scopes as string | null) ?? null,
    configId: (row.config_id as string | null) ?? null,
    loginMode: (row.login_mode as string | null) ?? null,
    hasSecret: Boolean(row.client_secret_envelope),
    hasBotToken: Boolean(row.bot_token_envelope),
  };
}

function envelope(value: { ciphertext: Buffer; nonce: Buffer; tag: Buffer; keyRef: string }) {
  return JSON.stringify({
    ciphertext: value.ciphertext.toString('base64'),
    iv: value.nonce.toString('base64'),
    tag: value.tag.toString('base64'),
    keyId: value.keyRef,
  });
}

/** Save or replace the application for a tenant. The secret is sealed here. */
export async function saveOAuthApp(
  tenantId: string,
  platform: string,
  input: {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    scopes?: string | null;
    configId?: string | null;
    loginMode?: string | null;
  }
): Promise<OAuthAppView> {
  const clientId = input.clientId.trim();
  const clientSecret = input.clientSecret.trim();
  const redirectUri = input.redirectUri.trim();

  if (!clientId || !clientSecret) {
    throw Object.assign(new Error('Client id and client secret are required.'), {
      status: 400,
      code: 'validation',
    });
  }

  // LinkedIn refuses anything that is not HTTPS, so refuse it here rather than
  // letting the provider fail later with an opaque error.
  if (!/^https:\/\/[^\s]+$/i.test(redirectUri)) {
    throw Object.assign(new Error('The redirect URI must be an https:// URL.'), {
      status: 400,
      code: 'validation',
    });
  }

  const sealed = seal(clientSecret, oauthAppContext(tenantId, platform));

  const saved = rows<Record<string, unknown>>(
    await db.execute(sql`
      INSERT INTO oauth_apps
        (tenant_id, platform, client_id, client_secret_envelope, redirect_uri, scopes,
         config_id, login_mode)
      VALUES (${tenantId}, ${platform}, ${clientId},
              ${JSON.stringify({
                ciphertext: sealed.ciphertext.toString('base64'),
                iv: sealed.nonce.toString('base64'),
                tag: sealed.tag.toString('base64'),
                keyId: sealed.keyRef,
              })}::jsonb,
              ${redirectUri}, ${input.scopes ?? null},
              ${input.configId ?? null}, ${input.loginMode ?? null})
      ON CONFLICT (tenant_id, platform) DO UPDATE SET
        client_id = EXCLUDED.client_id,
        client_secret_envelope = EXCLUDED.client_secret_envelope,
        redirect_uri = EXCLUDED.redirect_uri,
        scopes = EXCLUDED.scopes,
        config_id = EXCLUDED.config_id,
        login_mode = EXCLUDED.login_mode,
        updated_at = now()
      RETURNING platform, client_id, redirect_uri, scopes, config_id, login_mode,
                client_secret_envelope, bot_token_envelope
    `)
  )[0]!;

  return toView(saved);
}

/**
 * Save/replace the operator bot token without touching the client credentials
 * (so changing the token does not require re-entering the client secret).
 */
export async function saveOAuthAppBotToken(
  tenantId: string,
  platform: string,
  botToken: string
): Promise<OAuthAppView> {
  const token = botToken.trim();
  if (!token) {
    throw Object.assign(new Error('A bot token is required.'), { status: 400, code: 'validation' });
  }

  const sealed = seal(token, oauthAppContext(tenantId, platform));
  const saved = rows<Record<string, unknown>>(
    await db.execute(sql`
      UPDATE oauth_apps
      SET bot_token_envelope = ${envelope(sealed)}::jsonb, updated_at = now()
      WHERE tenant_id = ${tenantId} AND platform = ${platform}
      RETURNING platform, client_id, redirect_uri, scopes, config_id, login_mode,
                client_secret_envelope, bot_token_envelope
    `)
  )[0];

  if (!saved) {
    throw Object.assign(new Error('Save the Discord application first.'), {
      status: 400,
      code: 'validation',
    });
  }
  return toView(saved);
}

/** Safe read for the UI: never includes the secret. */
export async function getOAuthApp(
  tenantId: string,
  platform: string
): Promise<OAuthAppView | null> {
  const found = rows<Record<string, unknown>>(
    await db.execute(sql`
      SELECT platform, client_id, redirect_uri, scopes, config_id, login_mode,
             client_secret_envelope, bot_token_envelope
      FROM oauth_apps WHERE tenant_id = ${tenantId} AND platform = ${platform} LIMIT 1
    `)
  )[0];

  return found ? toView(found) : null;
}

/** Decrypted read, used only by the OAuth start/exchange paths. */
export async function getOAuthAppSecret(
  tenantId: string,
  platform: string
): Promise<OAuthAppSecret | null> {
  const found = rows<Record<string, unknown>>(
    await db.execute(sql`
      SELECT platform, client_id, redirect_uri, scopes, config_id, login_mode,
             client_secret_envelope, bot_token_envelope
      FROM oauth_apps WHERE tenant_id = ${tenantId} AND platform = ${platform} LIMIT 1
    `)
  )[0];

  if (!found) return null;

  const secretEnvelope = found.client_secret_envelope as {
    ciphertext: string;
    iv: string;
    tag: string;
    keyId: string;
  };

  let clientSecret: string;
  try {
    clientSecret = open(
      {
        ciphertext: Buffer.from(secretEnvelope.ciphertext, 'base64'),
        nonce: Buffer.from(secretEnvelope.iv, 'base64'),
        tag: Buffer.from(secretEnvelope.tag, 'base64'),
        keyRef: secretEnvelope.keyId,
      },
      oauthAppContext(tenantId, platform)
    );
  } catch {
    throw Object.assign(new Error('The stored app secret could not be decrypted.'), {
      status: 500,
      code: 'credential_unreadable',
    });
  }

  // Operator bot token (Discord). Absent is fine for OAuth-only channels.
  let botToken: string | undefined;
  const botEnvelope = found.bot_token_envelope as {
    ciphertext: string;
    iv: string;
    tag: string;
    keyId: string;
  } | null;

  if (botEnvelope) {
    try {
      botToken = open(
        {
          ciphertext: Buffer.from(botEnvelope.ciphertext, 'base64'),
          nonce: Buffer.from(botEnvelope.iv, 'base64'),
          tag: Buffer.from(botEnvelope.tag, 'base64'),
          keyRef: botEnvelope.keyId,
        },
        oauthAppContext(tenantId, platform)
      );
    } catch {
      botToken = undefined;
    }
  }

  return { ...toView(found), clientSecret, botToken };
}

/** The shape adapters take on `ConnectCtx.app`; core cannot import adapter types. */
export interface OAuthConnectApp {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes?: string;
  /** Facebook Login for Business configuration ID (Instagram Unified Login). */
  configId?: string;
  /** 'instagram' | 'unified' for Instagram; unused by other connectors. */
  loginMode?: string;
  /** Operator bot token for Discord; unused by OAuth-only channels. */
  botToken?: string;
}

/**
 * Narrow a stored app to what an adapter needs. Keeps the platform/hasSecret
 * bookkeeping out of the connect context, and turns `null` scopes into absent.
 */
export function toConnectApp(app: OAuthAppSecret | null): OAuthConnectApp | undefined {
  if (!app) return undefined;
  return {
    clientId: app.clientId,
    clientSecret: app.clientSecret,
    redirectUri: app.redirectUri,
    scopes: app.scopes ?? undefined,
    configId: app.configId ?? undefined,
    loginMode: app.loginMode ?? undefined,
    botToken: app.botToken,
  };
}

export async function deleteOAuthApp(tenantId: string, platform: string): Promise<boolean> {
  const removed = rows<{ id: string }>(
    await db.execute(sql`
      DELETE FROM oauth_apps WHERE tenant_id = ${tenantId} AND platform = ${platform}
      RETURNING id
    `)
  );

  return removed.length > 0;
}
