'use server';

import { revalidatePath } from 'next/cache';
import {
  getAccount,
  markDisconnected,
  readCredential,
  storeCredential,
  upsertAccount,
} from '@relay/core';
import { resolve } from '@relay/adapters';
import { requireSession } from '@/lib/session';
import type { ActionState } from './telegram-actions';

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'Request failed.';
}

/**
 * Connect Bluesky with an app password.
 *
 * The adapter opens an AT Protocol session and returns the sealed credential;
 * only the account row is exposed to the caller. The app password itself is
 * never stored.
 */
export async function connectBlueskyChannel(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  const session = await requireSession();
  if (!session.profileId) return { error: 'Create a profile before connecting a channel.' };

  const handle = String(formData.get('handle') ?? '').trim();
  const appPassword = String(formData.get('appPassword') ?? '').trim();
  const enableMessaging = formData.get('enableMessaging') === 'on';

  if (!handle) return { error: 'Enter the Bluesky handle.' };
  if (!appPassword) return { error: 'Paste the app password, not the account password.' };

  try {
    const adapter = resolve('bluesky');
    const connected = await adapter.connect.complete(
      { profileId: session.profileId },
      { handle, appPassword, enableMessaging }
    );

    await upsertAccount({
      profileId: session.profileId,
      tenantId: session.scope.tenantId,
      platform: 'bluesky',
      platformAccountRef: connected.platformAccountRef,
      displayName: connected.displayName,
      username: handle.toLowerCase(),
      status: 'active',
      capabilities: {
        ...adapter.capabilities,
        inbox: enableMessaging,
      } as unknown as Record<string, unknown>,
      credential: connected.credential,
    });

    revalidatePath('/channels');
    return {
      ok: true,
      message: `Connected ${connected.displayName ?? handle}.${
        enableMessaging ? ' DM sync is enabled.' : ' Publishing only; DMs are off.'
      }`,
    };
  } catch (error) {
    return { error: describe(error) };
  }
}

/** Refresh the access/refresh JWT pair and keep it sealed on the same account. */
export async function refreshBlueskySession(accountId: string): Promise<ActionState> {
  const session = await requireSession();

  try {
    const account = await getAccount(session.scope, accountId);
    const credential = await readCredential(account.id);
    const adapter = resolve('bluesky');

    if (!adapter.connect.refresh) {
      return { error: 'Bluesky cannot refresh this session. Reconnect instead.' };
    }

    const refreshed = await adapter.connect.refresh(
      {
        id: account.id,
        platform: 'bluesky',
        platformAccountRef: account.platformAccountRef,
        displayName: account.displayName ?? undefined,
      },
      credential
    );

    await storeCredential(account.id, refreshed);
    revalidatePath('/channels');
    return { ok: true, message: 'Bluesky session refreshed.' };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function disconnectBlueskyAccount(accountId: string): Promise<ActionState> {
  const session = await requireSession();

  try {
    const account = await getAccount(session.scope, accountId);
    const credential = await readCredential(account.id).catch(() => null);

    if (credential) {
      await resolve('bluesky')
        .connect.disconnect(
          {
            id: account.id,
            platform: 'bluesky',
            platformAccountRef: account.platformAccountRef,
            displayName: account.displayName ?? undefined,
          },
          credential
        )
        .catch(() => undefined);
    }

    await markDisconnected(account.id);
    revalidatePath('/channels');
    return { ok: true, message: 'Disconnected. The stored Bluesky session was deleted.' };
  } catch (error) {
    return { error: describe(error) };
  }
}
