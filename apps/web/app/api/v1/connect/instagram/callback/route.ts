import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import {
  completeConnectAttempt,
  consumeConnectAttempt,
  failConnectAttempt,
  findAccountByPlatformRef,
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
 * Instagram OAuth callback for both setups:
 *  - Unified Login (Facebook Login for Business): creates a pending account
 *    holding the System User token plus discovered assigned Instagram accounts.
 *  - Standalone Instagram Login: activates the connected professional account.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const params = request.nextUrl.searchParams;
  const state = params.get('state') ?? '';
  const code = params.get('code') ?? '';
  const denied = params.get('error');

  const fail = (reason: string) => {
    const url = new URL('/channels', config.APP_URL);
    url.searchParams.set('instagram', 'error');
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
  if (attempt.platform !== 'instagram') return fail('wrong_platform');

  const claimed = await consumeConnectAttempt(attempt.id);
  if (!claimed) return fail('state_used');

  try {
    const tenantId = await tenantForProfile(attempt.profileId);
    if (!tenantId) {
      await failConnectAttempt(attempt.id, 'no_profile', 'The profile no longer exists.');
      return fail('no_profile');
    }

    const adapter = resolve('instagram');
    const app = await getOAuthAppSecret(tenantId, 'instagram').catch(() => null);
    const connected = await adapter.connect.complete(
      { profileId: attempt.profileId, app: toConnectApp(app) },
      { code }
    );

    const pending = connected.platformAccountRef.endsWith(':unselected');
    const status = pending ? 'pending' : 'active';
    const username = connected.credential.extra?.instagramUsername ?? null;

    const existing = await findAccountByPlatformRef(
      'instagram',
      connected.platformAccountRef
    );
    let accountId: string;
    if (existing) {
      if (existing.tenantId !== tenantId || existing.profileId !== attempt.profileId) {
        await failConnectAttempt(
          attempt.id,
          'account_in_use',
          'That Instagram account is already connected elsewhere.'
        );
        return fail('account_in_use');
      }
      await setAccountDestination(existing.id, {
        platformAccountRef: connected.platformAccountRef,
        displayName: connected.displayName,
        ...(pending ? {} : { username }),
        status,
      });
      await storeCredential(existing.id, connected.credential);
      accountId = existing.id;
    } else {
      const account = await upsertAccount({
        profileId: attempt.profileId,
        tenantId,
        platform: 'instagram',
        platformAccountRef: connected.platformAccountRef,
        displayName: connected.displayName,
        ...(pending ? {} : { username }),
        status,
        capabilities: adapter.capabilities as unknown as Record<string, unknown>,
        credential: connected.credential,
      });
      accountId = account.id;
    }

    await completeConnectAttempt(attempt.id, accountId);

    const redirectPath = pending
      ? `/channels?instagram=pick&accountId=${encodeURIComponent(accountId)}`
      : '/channels?instagram=connected';
    const done = NextResponse.redirect(new URL(redirectPath, config.APP_URL));
    done.cookies.set(OAUTH_STATE_COOKIE, '', { path: '/', maxAge: 0 });
    return done;
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'OAuth exchange failed.';
    console.error('[instagram-callback]', error instanceof Error ? error.name : 'exchange_failed');
    await failConnectAttempt(attempt.id, 'exchange_failed', detail.slice(0, 300));
    return fail('exchange_failed');
  }
}
