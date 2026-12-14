import { NextRequest } from 'next/server';
import {
  assertAccountsOwned,
  listAccounts,
  markDisconnected,
  readCredential,
  setAccountHealth,
  upsertAccount,
} from '@relay/core';
import { resolve } from '@relay/adapters';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handler(async (request: NextRequest, scope) => {
  const profileId = request.nextUrl.searchParams.get('profileId');
  if (!profileId) {
    throw Object.assign(new Error('profileId is required.'), {
      status: 400,
      code: 'validation',
    });
  }
  return listAccounts(scope, profileId);
}, 'accounts');

/**
 * Re-read the provider directory. An account absent from it is flagged for
 * reconnect rather than deleted: a transient provider failure must not force
 * re-onboarding.
 */
export const POST = handler(
  async (request: NextRequest, scope) => {
    const body = (await request.json()) as { profileId?: string; accountIds?: string[] };
    if (!body.profileId || !body.accountIds?.length) {
      throw Object.assign(new Error('profileId and accountIds are required.'), {
        status: 400,
        code: 'validation',
      });
    }

    const checked = await assertAccountsOwned(scope, body.profileId, body.accountIds);
    const results: Array<{ accountId: string; needsReconnect: boolean; issues: string[] }> = [];

    for (const account of checked) {
      try {
        const credential = await readCredential(account.id);
        const adapter = resolve(account.platform);
        const health = await adapter.connect.health(
          {
            id: account.id,
            platform: account.platform as never,
            platformAccountRef: account.platformAccountRef,
            displayName: account.displayName ?? undefined,
          },
          {
            token: credential.token,
            refreshToken: credential.refreshToken,
            accountRef: credential.accountRef,
            expiresAt: credential.expiresAt,
            extra: credential.extra,
          }
        );

        await setAccountHealth(account.id, health);
        results.push({
          accountId: account.id,
          needsReconnect: health.needsReconnect,
          issues: health.issues,
        });
      } catch (error) {
        // A health read that throws is itself a reconnect signal.
        await setAccountHealth(account.id, {
          tokenValid: false,
          canPost: false,
          canFetch: false,
          needsReconnect: true,
          issues: [error instanceof Error ? error.message : 'Health check failed'],
        });
        results.push({
          accountId: account.id,
          needsReconnect: true,
          issues: ['Health check failed'],
        });
      }
    }

    return { refreshed: results.length, accounts: results };
  },
  'accounts',
  { write: true }
);

