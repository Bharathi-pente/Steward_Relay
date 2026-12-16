import { sql } from 'drizzle-orm';
import { db, rows } from '../db/client';
import { oauthAppContext, open, seal } from '../security/vault';

/**
 * Mastodon per-instance OAuth app registrations.
 *
 * Mastodon uses dynamic client registration, so unlike YouTube/Slack there is
 * no single tenant app row. Each tenant + instance + redirect + scope set gets
 * its own registration whose secret is sealed with the same vault.
 */

export interface MastodonAppSecret {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string[];
  instanceOrigin: string;
}

function contextFor(tenantId: string, instanceOrigin: string): string {
  return oauthAppContext(tenantId, `mastodon:${instanceOrigin}`);
}

function scopeText(scopes: string[]): string {
  return [...new Set(scopes.map((scope) => scope.trim()).filter(Boolean))].join(' ');
}

export async function saveMastodonApp(input: {
  tenantId: string;
  instanceOrigin: string;
  redirectUri: string;
  scopes: string[];
  clientId: string;
  clientSecret: string;
}): Promise<void> {
  const instanceOrigin = input.instanceOrigin.trim().replace(/\/+$/, '');
  const scopes = scopeText(input.scopes);
  const sealed = seal(input.clientSecret, contextFor(input.tenantId, instanceOrigin));
  const envelopeJson = JSON.stringify({
    ciphertext: sealed.ciphertext.toString('base64'),
    iv: sealed.nonce.toString('base64'),
    tag: sealed.tag.toString('base64'),
    keyId: sealed.keyRef,
  });

  await db.execute(sql`
    INSERT INTO mastodon_apps
      (tenant_id, instance_origin, redirect_uri, scopes, client_id, client_secret_envelope)
    VALUES
      (${input.tenantId}, ${instanceOrigin}, ${input.redirectUri}, ${scopes},
       ${input.clientId}, ${envelopeJson}::jsonb)
    ON CONFLICT (tenant_id, instance_origin, redirect_uri, scopes) DO UPDATE SET
      client_id = EXCLUDED.client_id,
      client_secret_envelope = EXCLUDED.client_secret_envelope,
      updated_at = now()
  `);
}

export async function getMastodonAppSecret(
  tenantId: string,
  instanceOrigin: string,
  redirectUri: string,
  scopes: string[]
): Promise<MastodonAppSecret | null> {
  const origin = instanceOrigin.trim().replace(/\/+$/, '');
  const text = scopeText(scopes);
  const found = rows<{
    instance_origin: string;
    redirect_uri: string;
    scopes: string;
    client_id: string;
    client_secret_envelope: {
      ciphertext: string;
      iv: string;
      tag: string;
      keyId: string;
    };
  }>(
    await db.execute(sql`
      SELECT instance_origin, redirect_uri, scopes, client_id, client_secret_envelope
      FROM mastodon_apps
      WHERE tenant_id = ${tenantId}
        AND instance_origin = ${origin}
        AND redirect_uri = ${redirectUri}
        AND scopes = ${text}
      LIMIT 1
    `)
  )[0];
  if (!found) return null;

  let clientSecret: string;
  try {
    clientSecret = open(
      {
        ciphertext: Buffer.from(found.client_secret_envelope.ciphertext, 'base64'),
        nonce: Buffer.from(found.client_secret_envelope.iv, 'base64'),
        tag: Buffer.from(found.client_secret_envelope.tag, 'base64'),
        keyRef: found.client_secret_envelope.keyId,
      },
      contextFor(tenantId, found.instance_origin)
    );
  } catch {
    throw Object.assign(new Error('The stored Mastodon app secret could not be decrypted.'), {
      status: 500,
      code: 'credential_unreadable',
    });
  }

  return {
    clientId: found.client_id,
    clientSecret,
    redirectUri: found.redirect_uri,
    scopes: found.scopes.split(/\s+/).filter(Boolean),
    instanceOrigin: found.instance_origin,
  };
}
