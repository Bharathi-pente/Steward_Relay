import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import {
  completeConnectAttempt,
  consumeConnectAttempt,
  failConnectAttempt,
  findConnectAttemptByState,
  getMastodonAppSecret,
  tenantForProfile,
  upsertAccount,
  config,
} from '@relay/core';
import { resolve } from '@relay/adapters';
import { OAUTH_STATE_COOKIE } from '@/lib/oauth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Mastodon OAuth callback.
 *
 * The instance origin, redirect URI, scopes and PKCE verifier come from the
 * server-stored connection attempt, never from query parameters. The code is
 * exchanged server-side and the token is sealed by upsertAccount.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const params = request.nextUrl.searchParams;
  const state = params.get('state') ?? '';
  const code = params.get('code') ?? '';
  const denied = params.get('error');

  const fail = (reason: string) => {
    const url = new URL('/channels', config.APP_URL);
    url.searchParams.set('mastodon', 'error');
    url.searchParams.set('reason', reason);
    return NextResponse.redirect(url);
  };

  if (denied) return fail('consent_denied');
  if (!state || !code) return fail('missing_code');

  const cookie = request.cookies.get(OAUTH_STATE_COOKIE)?.value;
  if (!cookie || cookie !== state) return fail('state_mismatch');

  const stateHash = createHash('sha256').update(state).digest('hex');
  const attempt = await findConnectAttemptByState(stateHash);

  if (!attempt) return fail('unknown_state');
  if (attempt.consumedAt) return fail('state_used');
  if (new Date(attempt.expiresAt).getTime() < Date.now()) return fail('state_expired');
  if (attempt.platform !== 'mastodon') return fail('wrong_platform');

  const options = (attempt.options ?? {}) as {
    instanceOrigin?: string;
    redirectUri?: string;
    scopes?: string[];
    codeVerifier?: string;
  };

  const claimed = await consumeConnectAttempt(attempt.id);
  if (!claimed) return fail('state_used');

  try {
    const tenantId = await tenantForProfile(attempt.profileId);
    if (!tenantId) {
      await failConnectAttempt(attempt.id, 'no_profile', 'The profile no longer exists.');
      return fail('no_profile');
    }
    if (!options.instanceOrigin || !options.redirectUri || !Array.isArray(options.scopes)) {
      await failConnectAttempt(attempt.id, 'missing_options', 'The OAuth attempt is incomplete.');
      return fail('missing_options');
    }

    const appSecret = await getMastodonAppSecret(
      tenantId,
      options.instanceOrigin,
      options.redirectUri,
      options.scopes
    );
    if (!appSecret) {
      await failConnectAttempt(attempt.id, 'missing_app', 'No Mastodon app registration found.');
      return fail('missing_app');
    }

    const adapter = resolve('mastodon');
    const connected = await adapter.connect.complete(
      {
        profileId: attempt.profileId,
        instanceOrigin: options.instanceOrigin,
        app: {
          clientId: appSecret.clientId,
          clientSecret: appSecret.clientSecret,
          redirectUri: appSecret.redirectUri,
          scopes: appSecret.scopes.join(' '),
        },
      },
      {
        code,
        instanceOrigin: options.instanceOrigin,
        codeVerifier: options.codeVerifier,
      }
    );

    const maxCharacters = Number(connected.credential.extra?.maxCharacters ?? 500) || 500;
    const maxMediaAttachments = Number(connected.credential.extra?.maxMediaAttachments ?? 4) || 4;
    const capabilities = {
      ...adapter.capabilities,
      media: { ...adapter.capabilities.media, maxItems: maxMediaAttachments },
      mastodon: { maxCharacters, maxMediaAttachments },
    };

    const host = new URL(options.instanceOrigin).hostname;
    const acct = connected.credential.extra?.acct ?? connected.platformAccountRef;
    const account = await upsertAccount({
      profileId: attempt.profileId,
      tenantId,
      platform: 'mastodon',
      platformAccountRef: connected.platformAccountRef,
      displayName: connected.displayName,
      username: acct.includes('@') ? acct : `@${acct}@${host}`,
      status: 'active',
      capabilities: capabilities as unknown as Record<string, unknown>,
      credential: connected.credential,
    });

    await completeConnectAttempt(attempt.id, account.id);

    const done = NextResponse.redirect(new URL('/channels?mastodon=connected', config.APP_URL));
    done.cookies.set(OAUTH_STATE_COOKIE, '', { path: '/', maxAge: 0 });
    return done;
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'OAuth exchange failed.';
    console.error('[mastodon-callback]', detail);
    await failConnectAttempt(attempt.id, 'exchange_failed', detail.slice(0, 300));
    return fail(`exchange_failed: ${detail.slice(0, 140)}`);
  }
}
