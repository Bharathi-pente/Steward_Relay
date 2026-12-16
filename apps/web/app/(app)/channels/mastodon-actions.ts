'use server';

import { cookies } from 'next/headers';
import { createHash, randomBytes } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import {
  getAccount,
  getMastodonAppSecret,
  markDisconnected,
  recordConnectAttempt,
  saveMastodonApp,
} from '@relay/core';
import {
  DEFAULT_MASTODON_SCOPES,
  discoverMastodonInstance,
  registerMastodonApp,
  resolve,
} from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { OAUTH_STATE_COOKIE } from '@/lib/oauth';

function mastodonRedirectUri(): string {
  const appUrl = (process.env.APP_URL ?? '').replace(/\/+$/, '');
  const configured = (process.env.MASTODON_REDIRECT_URI ?? '').trim();
  const uri =
    configured ||
    (appUrl.startsWith('https://') ? `${appUrl}/api/v1/connect/mastodon/callback` : '');
  if (!/^https:\/\//i.test(uri)) {
    throw new Error(
      'Mastodon needs an https redirect URI. Configure APP_URL as https://… or set MASTODON_REDIRECT_URI.'
    );
  }
  return uri;
}

/**
 * Start Mastodon OAuth for a user-supplied instance.
 *
 * The instance is discovered and DNS-validated, a per-instance app is
 * registered on demand, and PKCE is used when the instance supports it. The
 * PKCE verifier and origin travel in the server-stored connection attempt.
 */
export async function connectMastodon(
  instanceInput: string
): Promise<{ ok: boolean; url?: string; error?: string }> {
  const session = await requireSession();
  if (!session.profileId) {
    return { ok: false, error: 'Create a profile before connecting a channel.' };
  }

  try {
    const instance = await discoverMastodonInstance(instanceInput);
    const redirectUri = mastodonRedirectUri();
    const scopes = DEFAULT_MASTODON_SCOPES;
    const website = (process.env.APP_URL ?? '').replace(/\/+$/, '');

    let app = await getMastodonAppSecret(
      session.scope.tenantId,
      instance.origin,
      redirectUri,
      scopes
    );
    if (!app) {
      const registered = await registerMastodonApp({
        origin: instance.origin,
        redirectUri,
        scopes,
        ...(website.startsWith('https://') ? { website } : {}),
      });
      await saveMastodonApp({
        tenantId: session.scope.tenantId,
        instanceOrigin: instance.origin,
        redirectUri,
        scopes,
        clientId: registered.clientId,
        clientSecret: registered.clientSecret,
      });
      app = {
        clientId: registered.clientId,
        clientSecret: registered.clientSecret,
        redirectUri,
        scopes,
        instanceOrigin: instance.origin,
      };
    }

    let codeVerifier: string | undefined;
    let codeChallenge: string | undefined;
    if (instance.supportsPkce) {
      codeVerifier = randomBytes(32).toString('base64url');
      codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    }

    const adapter = resolve('mastodon');
    const start = await adapter.connect.start(
      {
        profileId: session.profileId,
        instanceOrigin: instance.origin,
        app: {
          clientId: app.clientId,
          clientSecret: app.clientSecret,
          redirectUri: app.redirectUri,
          scopes: app.scopes.join(' '),
        },
      },
      codeChallenge ? { codeChallenge, codeChallengeMethod: 'S256' } : {}
    );
    if (start.kind !== 'redirect') {
      return { ok: false, error: 'Mastodon returned an unexpected connect step.' };
    }

    await recordConnectAttempt({
      profileId: session.profileId,
      platform: 'mastodon',
      state: 'awaiting_selection',
      stateToken: createHash('sha256').update(start.state).digest('hex'),
      options: {
        instanceOrigin: instance.origin,
        redirectUri,
        scopes,
        codeVerifier: codeVerifier ?? null,
      },
      expiresAt: new Date(Date.now() + 10 * 60_000),
    });

    const store = await cookies();
    store.set(OAUTH_STATE_COOKIE, start.state, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 600,
      secure: (process.env.APP_URL ?? '').startsWith('https://'),
    });

    return { ok: true, url: start.url };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not start Mastodon.',
    };
  }
}

export async function disconnectMastodon(accountId: string): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'mastodon') {
      return { ok: false, error: 'That account is not a Mastodon connection.' };
    }
    await markDisconnected(accountId);
    revalidatePath('/channels');
    revalidatePath('/publish');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not disconnect.' };
  }
}