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
  hasSecret: boolean;
}

export interface OAuthAppSecret extends OAuthAppView {
  clientSecret: string;
}

function toView(row: Record<string, unknown>): OAuthAppView {
  return {
    platform: String(row.platform),
    clientId: String(row.client_id),
    redirectUri: String(row.redirect_uri),
    scopes: (row.scopes as string | null) ?? null,
    hasSecret: Boolean(row.client_secret_envelope),
  };
}

/** Save or replace the application for a tenant. The secret is sealed here. */
export async function saveOAuthApp(
  tenantId: string,
  platform: string,
  input: { clientId: string; clientSecret: string; redirectUri: string; scopes?: string | null }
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
        (tenant_id, platform, client_id, client_secret_envelope, redirect_uri, scopes)
      VALUES (${tenantId}, ${platform}, ${clientId},
              ${JSON.stringify({
                ciphertext: sealed.ciphertext.toString('base64'),
                iv: sealed.nonce.toString('base64'),
                tag: sealed.tag.toString('base64'),
                keyId: sealed.keyRef,
              })}::jsonb,
              ${redirectUri}, ${input.scopes ?? null})
      ON CONFLICT (tenant_id, platform) DO UPDATE SET
        client_id = EXCLUDED.client_id,
        client_secret_envelope = EXCLUDED.client_secret_envelope,
        redirect_uri = EXCLUDED.redirect_uri,
        scopes = EXCLUDED.scopes,
        updated_at = now()
      RETURNING platform, client_id, redirect_uri, scopes, client_secret_envelope
    `)
  )[0]!;

  return toView(saved);
}

/** Safe read for the UI: never includes the secret. */
export async function getOAuthApp(
  tenantId: string,
  platform: string
): Promise<OAuthAppView | null> {
  const found = rows<Record<string, unknown>>(
    await db.execute(sql`
      SELECT platform, client_id, redirect_uri, scopes, client_secret_envelope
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
      SELECT platform, client_id, redirect_uri, scopes, client_secret_envelope
      FROM oauth_apps WHERE tenant_id = ${tenantId} AND platform = ${platform} LIMIT 1
    `)
  )[0];

  if (!found) return null;

  const envelope = found.client_secret_envelope as {
    ciphertext: string;
    iv: string;
    tag: string;
    keyId: string;
  };

  let clientSecret: string;
  try {
    clientSecret = open(
      {
        ciphertext: Buffer.from(envelope.ciphertext, 'base64'),
        nonce: Buffer.from(envelope.iv, 'base64'),
        tag: Buffer.from(envelope.tag, 'base64'),
        keyRef: envelope.keyId,
      },
      oauthAppContext(tenantId, platform)
    );
  } catch {
    throw Object.assign(new Error('The stored app secret could not be decrypted.'), {
      status: 500,
      code: 'credential_unreadable',
    });
  }

  return { ...toView(found), clientSecret };
}

/** The shape adapters take on `ConnectCtx.app`; core cannot import adapter types. */
export interface OAuthConnectApp {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes?: string;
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
