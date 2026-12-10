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
 * OAuth callback.
 *
 * This is a browser redirect, so it carries no bearer token — the whole
 * authorisation is expected to arrive from the signed-in user's browser.
 * Therefore the state must be doing three jobs at once:
 *
 *   1. identifying the attempt (looked up by hash),
 *   2. proving it has not already been used (consumed atomically),
 *   3. proving the same browser came back (cookie set when the flow started).
 *
 * Anything that fails becomes a short, non-secret error code in the redirect.
 * The provider's own tokens and raw error bodies never reach the URL or a log.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const params = request.nextUrl.searchParams;
  const state = params.get('state') ?? '';
  const code = params.get('code') ?? '';
  const denied = params.get('error');

  const fail = (reason: string) =>
    NextResponse.redirect(new URL(`/channels?linkedin=error&reason=${reason}`, config.APP_URL));

  if (denied) return fail('consent_denied');
  if (!state || !code) return fail('missing_code');

  // Browser binding: the cookie must be the same state the URL carries.
  const cookie = request.cookies.get(OAUTH_STATE_COOKIE)?.value;
  if (!cookie || cookie !== state) return fail('state_mismatch');

  const stateHash = createHash('sha256').update(state).digest('hex');
  const attempt = await findConnectAttemptByState(stateHash);

  if (!attempt) return fail('unknown_state');
  if (attempt.consumedAt) return fail('state_used');
  if (new Date(attempt.expiresAt).getTime() < Date.now()) return fail('state_expired');
  if (attempt.platform !== 'linkedin') return fail('wrong_platform');

  // Single use: if another callback won the race, stop here.
  const claimed = await consumeConnectAttempt(attempt.id);
  if (!claimed) return fail('state_used');

  try {
    const tenantId = await tenantForProfile(attempt.profileId);
    if (!tenantId) {
      await failConnectAttempt(attempt.id, 'no_profile', 'The profile no longer exists.');
      return fail('no_profile');
    }

    const adapter = resolve('linkedin');

    // The exchange needs the same application that started the flow.
    const app = await getOAuthAppSecret(tenantId, 'linkedin').catch(() => null);

    const connected = await adapter.connect.complete(
      { profileId: attempt.profileId, app: toConnectApp(app) },
      { code }
    );

    await upsertAccount({
      profileId: attempt.profileId,
      tenantId,
      platform: 'linkedin',
      platformAccountRef: connected.platformAccountRef,
      displayName: connected.displayName,
      status: 'active',
      capabilities: adapter.capabilities as unknown as Record<string, unknown>,
      credential: {
        token: connected.credential.token,
        accountRef: connected.platformAccountRef,
        expiresAt: connected.credential.expiresAt,
      },
    });

    await completeConnectAttempt(attempt.id, connected.platformAccountRef);

    const done = NextResponse.redirect(new URL('/channels?linkedin=connected', config.APP_URL));
    done.cookies.set(OAUTH_STATE_COOKIE, '', { path: '/', maxAge: 0 });
    return done;
  } catch (error) {
    // Sanitised: the adapter's message may quote a provider body, so only the
    // kind of failure is recorded, never the payload.
    const reason = error instanceof Error ? error.name : 'exchange_failed';
    await failConnectAttempt(attempt.id, reason.toLowerCase(), 'OAuth exchange failed.');
    return fail('exchange_failed');
  }
}
