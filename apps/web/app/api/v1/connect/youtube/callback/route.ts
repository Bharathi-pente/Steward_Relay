import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import {
  completeConnectAttempt,
  consumeConnectAttempt,
  failConnectAttempt,
  findConnectAttemptByState,
  getOAuthAppSecret,
  tenantForProfile,
  toConnectApp,
  upsertAccount,
  config,
} from '@relay/core';
import { resolve } from '@relay/adapters';
import { OAUTH_STATE_COOKIE } from '@/lib/oauth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Google/YouTube OAuth callback.
 *
 * The state is single-use and browser-bound exactly like the other OAuth
 * connectors. Only safe metadata and the Relay account id leave this route.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const params = request.nextUrl.searchParams;
  const state = params.get('state') ?? '';
  const code = params.get('code') ?? '';
  const denied = params.get('error');

  const fail = (reason: string) =>
    NextResponse.redirect(new URL(`/channels?youtube=error&reason=${reason}`, config.APP_URL));

  if (denied) return fail('consent_denied');
  if (!state || !code) return fail('missing_code');

  const cookie = request.cookies.get(OAUTH_STATE_COOKIE)?.value;
  if (!cookie || cookie !== state) return fail('state_mismatch');

  const stateHash = createHash('sha256').update(state).digest('hex');
  const attempt = await findConnectAttemptByState(stateHash);

  if (!attempt) return fail('unknown_state');
  if (attempt.consumedAt) return fail('state_used');
  if (new Date(attempt.expiresAt).getTime() < Date.now()) return fail('state_expired');
  if (attempt.platform !== 'youtube') return fail('wrong_platform');

  const claimed = await consumeConnectAttempt(attempt.id);
  if (!claimed) return fail('state_used');

  try {
    const tenantId = await tenantForProfile(attempt.profileId);
    if (!tenantId) {
      await failConnectAttempt(attempt.id, 'no_profile', 'The profile no longer exists.');
      return fail('no_profile');
    }

    const adapter = resolve('youtube');
    const app = await getOAuthAppSecret(tenantId, 'youtube').catch(() => null);

    const connected = await adapter.connect.complete(
      { profileId: attempt.profileId, app: toConnectApp(app) },
      { code }
    );

    const account = await upsertAccount({
      profileId: attempt.profileId,
      tenantId,
      platform: 'youtube',
      platformAccountRef: connected.platformAccountRef,
      displayName: connected.displayName,
      username: connected.credential.extra?.handle ?? connected.platformAccountRef,
      status: 'active',
      capabilities: adapter.capabilities as unknown as Record<string, unknown>,
      credential: connected.credential,
    });

    await completeConnectAttempt(attempt.id, account.id);

    const done = NextResponse.redirect(
      new URL('/channels?youtube=connected', config.APP_URL)
    );
    done.cookies.set(OAUTH_STATE_COOKIE, '', { path: '/', maxAge: 0 });
    return done;
  } catch (error) {
    console.error(
      '[youtube-callback]',
      error instanceof Error ? error.name : 'exchange_failed'
    );
    await failConnectAttempt(attempt.id, 'exchange_failed', 'OAuth exchange failed.');
    return fail('exchange_failed');
  }
}
