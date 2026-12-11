import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import {
  completeConnectAttempt,
  consumeConnectAttempt,
  failConnectAttempt,
  findAccountByPrefix,
  findConnectAttemptByState,
  getOAuthAppSecret,
  setAccountDestination,
  storeCredential,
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
 * Slack OAuth callback.
 *
 * The code is exchanged server-side; the bot token never reaches the browser.
 * The account is created as `pending` with an `<team>:unselected` ref, then the
 * Channels → Slack picker activates a specific channel.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const params = request.nextUrl.searchParams;
  const state = params.get('state') ?? '';
  const code = params.get('code') ?? '';
  const denied = params.get('error');

  const fail = (reason: string) => {
    const url = new URL('/channels', config.APP_URL);
    url.searchParams.set('slack', 'error');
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
  if (attempt.platform !== 'slack') return fail('wrong_platform');

  const claimed = await consumeConnectAttempt(attempt.id);
  if (!claimed) return fail('state_used');

  try {
    const tenantId = await tenantForProfile(attempt.profileId);
    if (!tenantId) {
      await failConnectAttempt(attempt.id, 'no_profile', 'The profile no longer exists.');
      return fail('no_profile');
    }

    const adapter = resolve('slack');
    const app = await getOAuthAppSecret(tenantId, 'slack').catch(() => null);

    const connected = await adapter.connect.complete(
      { profileId: attempt.profileId, app: toConnectApp(app) },
      { code }
    );

    const teamId = connected.platformAccountRef;

    // Reconnecting an existing team must revive the same account row. Inserting
    // a second `<team>:unselected` row would collide with the old channel ref on
    // select, so reuse whatever account this team already has.
    const existing = await findAccountByPrefix(tenantId, attempt.profileId, 'slack', `${teamId}:`);

    let accountId: string;
    if (existing) {
      await setAccountDestination(existing.id, {
        platformAccountRef: `${teamId}:unselected`,
        displayName: connected.displayName,
        status: 'pending',
      });
      await storeCredential(existing.id, connected.credential);
      accountId = existing.id;
    } else {
      const account = await upsertAccount({
        profileId: attempt.profileId,
        tenantId,
        platform: 'slack',
        platformAccountRef: `${teamId}:unselected`,
        displayName: connected.displayName,
        status: 'pending',
        capabilities: adapter.capabilities as unknown as Record<string, unknown>,
        credential: connected.credential,
      });
      accountId = account.id;
    }

    await completeConnectAttempt(attempt.id, accountId);

    const done = NextResponse.redirect(
      new URL(`/channels?slack=pick&accountId=${encodeURIComponent(accountId)}`, config.APP_URL)
    );
    done.cookies.set(OAUTH_STATE_COOKIE, '', { path: '/', maxAge: 0 });
    return done;
  } catch (error) {
    // Keep the provider's reason (e.g. bad_client_secret, invalid_code,
    // redirect_uri_mismatch) — it is an error code, not a secret.
    const detail = error instanceof Error ? error.message : 'OAuth exchange failed.';
    console.error('[slack-callback]', detail);
    await failConnectAttempt(attempt.id, 'exchange_failed', detail.slice(0, 300));
    return fail(`exchange_failed: ${detail.slice(0, 140)}`);
  }
}
