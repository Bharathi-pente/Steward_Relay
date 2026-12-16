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
 * Blogger/Google OAuth callback.
 *
 * The authorization code is exchanged server-side and tokens are sealed by
 * upsertAccount. The account starts pending; Channels → Blogger lists the
 * Google blogs and activates one Relay account per selected blog.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const params = request.nextUrl.searchParams;
  const state = params.get('state') ?? '';
  const code = params.get('code') ?? '';
  const denied = params.get('error');

  const fail = (reason: string) => {
    const url = new URL('/channels', config.APP_URL);
    url.searchParams.set('blogger', 'error');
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
  if (attempt.platform !== 'blogger') return fail('wrong_platform');

  const claimed = await consumeConnectAttempt(attempt.id);
  if (!claimed) return fail('state_used');

  try {
    const tenantId = await tenantForProfile(attempt.profileId);
    if (!tenantId) {
      await failConnectAttempt(attempt.id, 'no_profile', 'The profile no longer exists.');
      return fail('no_profile');
    }

    const adapter = resolve('blogger');
    const app = await getOAuthAppSecret(tenantId, 'blogger').catch(() => null);
    const connected = await adapter.connect.complete(
      { profileId: attempt.profileId, app: toConnectApp(app) },
      { code }
    );

    const account = await upsertAccount({
      profileId: attempt.profileId,
      tenantId,
      platform: 'blogger',
      platformAccountRef: connected.platformAccountRef,
      displayName: connected.displayName,
      username: connected.credential.extra?.googleDisplayName ?? null,
      status: 'pending',
      capabilities: adapter.capabilities as unknown as Record<string, unknown>,
      credential: connected.credential,
    });

    await completeConnectAttempt(attempt.id, account.id);

    const done = NextResponse.redirect(
      new URL(`/channels?blogger=pick&accountId=${encodeURIComponent(account.id)}`, config.APP_URL)
    );
    done.cookies.set(OAUTH_STATE_COOKIE, '', { path: '/', maxAge: 0 });
    return done;
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'OAuth exchange failed.';
    console.error('[blogger-callback]', detail);
    await failConnectAttempt(attempt.id, 'exchange_failed', detail.slice(0, 300));
    return fail(`exchange_failed: ${detail.slice(0, 140)}`);
  }
}
