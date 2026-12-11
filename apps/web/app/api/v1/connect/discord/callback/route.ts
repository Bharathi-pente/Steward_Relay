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
 * Discord OAuth callback.
 *
 * The bot-install flow returns `guild_id` on the callback. The adapter verifies
 * the installer manages that guild and confirms the bot is present; the account
 * is created as `pending` with `<guild>:unselected`, then a channel is chosen.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const params = request.nextUrl.searchParams;
  const state = params.get('state') ?? '';
  const code = params.get('code') ?? '';
  const guildId = params.get('guild_id') ?? '';
  const denied = params.get('error');

  const fail = (reason: string) => {
    const url = new URL('/channels', config.APP_URL);
    url.searchParams.set('discord', 'error');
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
  if (attempt.platform !== 'discord') return fail('wrong_platform');

  const claimed = await consumeConnectAttempt(attempt.id);
  if (!claimed) return fail('state_used');

  try {
    const tenantId = await tenantForProfile(attempt.profileId);
    if (!tenantId) {
      await failConnectAttempt(attempt.id, 'no_profile', 'The profile no longer exists.');
      return fail('no_profile');
    }

    const adapter = resolve('discord');
    const app = await getOAuthAppSecret(tenantId, 'discord').catch(() => null);

    const connected = await adapter.connect.complete(
      { profileId: attempt.profileId, app: toConnectApp(app) },
      { code, guildId }
    );

    const guild = connected.platformAccountRef.split(':')[0];

    // Reconnect must revive the guild's existing account row; a second
    // `<guild>:unselected` row would collide with the old channel ref.
    const existing = await findAccountByPrefix(tenantId, attempt.profileId, 'discord', `${guild}:`);

    let accountId: string;
    if (existing) {
      await setAccountDestination(existing.id, {
        platformAccountRef: `${guild}:unselected`,
        displayName: connected.displayName,
        status: 'pending',
      });
      await storeCredential(existing.id, connected.credential);
      accountId = existing.id;
    } else {
      const account = await upsertAccount({
        profileId: attempt.profileId,
        tenantId,
        platform: 'discord',
        platformAccountRef: connected.platformAccountRef,
        displayName: connected.displayName,
        status: 'pending',
        capabilities: adapter.capabilities as unknown as Record<string, unknown>,
        credential: connected.credential,
      });
      accountId = account.id;
    }

    await completeConnectAttempt(attempt.id, accountId);

    const done = NextResponse.redirect(
      new URL(`/channels?discord=pick&accountId=${encodeURIComponent(accountId)}`, config.APP_URL)
    );
    done.cookies.set(OAUTH_STATE_COOKIE, '', { path: '/', maxAge: 0 });
    return done;
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'OAuth exchange failed.';
    console.error('[discord-callback]', detail);
    await failConnectAttempt(attempt.id, 'exchange_failed', detail.slice(0, 300));
    return fail(`exchange_failed: ${detail.slice(0, 140)}`);
  }
}
