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
 * Threads OAuth callback. One connection represents one Threads profile; no
 * Page picker is involved. Tokens are exchanged and stored server-side only.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const params = request.nextUrl.searchParams;
  const state = params.get('state') ?? '';
  const code = params.get('code') ?? '';
  const denied = params.get('error');

  const fail = (reason: string) => {
    const url = new URL('/channels', config.APP_URL);
    url.searchParams.set('threads', 'error');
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
  if (attempt.platform !== 'threads') return fail('wrong_platform');

  const claimed = await consumeConnectAttempt(attempt.id);
  if (!claimed) return fail('state_used');

  try {
    const tenantId = await tenantForProfile(attempt.profileId);
    if (!tenantId) {
      await failConnectAttempt(attempt.id, 'no_profile', 'The profile no longer exists.');
      return fail('no_profile');
    }

    const adapter = resolve('threads');
    const app = await getOAuthAppSecret(tenantId, 'threads').catch(() => null);
    const connected = await adapter.connect.complete(
      { profileId: attempt.profileId, app: toConnectApp(app) },
      { code }
    );

    const username = connected.credential.extra?.threadsUsername ?? null;
    const existing = await findAccountByPlatformRef('threads', connected.platformAccountRef);
    let accountId: string;
    if (existing) {
      if (existing.tenantId !== tenantId || existing.profileId !== attempt.profileId) {
        await failConnectAttempt(
          attempt.id,
          'account_in_use',
          'That Threads profile is already connected elsewhere.'
        );
        return fail('account_in_use');
      }
      await setAccountDestination(existing.id, {
        platformAccountRef: connected.platformAccountRef,
        displayName: connected.displayName,
        ...(username ? { username } : {}),
        status: 'active',
      });
      await storeCredential(existing.id, connected.credential);
      accountId = existing.id;
    } else {
      const account = await upsertAccount({
        profileId: attempt.profileId,
        tenantId,
        platform: 'threads',
        platformAccountRef: connected.platformAccountRef,
        displayName: connected.displayName,
        ...(username ? { username } : {}),
        status: 'active',
        capabilities: adapter.capabilities as unknown as Record<string, unknown>,
        credential: connected.credential,
      });
      accountId = account.id;
    }

    await completeConnectAttempt(attempt.id, accountId);

    const done = NextResponse.redirect(new URL('/channels?threads=connected', config.APP_URL));
    done.cookies.set(OAUTH_STATE_COOKIE, '', { path: '/', maxAge: 0 });
    return done;
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'OAuth exchange failed.';
    console.error('[threads-callback]', error instanceof Error ? error.name : 'exchange_failed');
    await failConnectAttempt(attempt.id, 'exchange_failed', detail.slice(0, 300));
    return fail('exchange_failed');
  }
}
