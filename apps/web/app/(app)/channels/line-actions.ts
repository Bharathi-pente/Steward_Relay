'use server';

import { revalidatePath } from 'next/cache';
import {
  findAccountByPlatformRef,
  getAccount,
  markDisconnected,
  upsertAccount,
} from '@relay/core';
import { resolve } from '@relay/adapters';
import { requireSession } from '@/lib/session';
import type { ActionState } from './telegram-actions';

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'Request failed.';
}

/**
 * Connect a LINE Official Account.
 *
 * The channel secret and access token go straight into the sealed credential;
 * the card only ever displays the webhook URL (connection id, never a secret).
 */
export async function connectLineAccount(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  const session = await requireSession();
  if (!session.profileId) return { error: 'Create a profile before connecting a channel.' };

  const channelId = String(formData.get('channelId') ?? '').trim();
  const channelSecret = String(formData.get('channelSecret') ?? '').trim();
  const channelAccessToken = String(formData.get('channelAccessToken') ?? '').trim();

  if (!channelId) return { error: 'Enter the LINE Channel ID.' };
  if (!channelSecret) return { error: 'Enter the LINE Channel secret.' };
  if (!channelAccessToken) return { error: 'Enter the LINE Channel access token.' };

  try {
    const adapter = resolve('line');
    const connected = await adapter.connect.complete(
      { profileId: session.profileId },
      { channelId, channelSecret, channelAccessToken }
    );

    const existing = await findAccountByPlatformRef('line', connected.platformAccountRef);
    if (existing && existing.tenantId !== session.scope.tenantId) {
      return { error: 'This LINE channel is already connected to another workspace.' };
    }

    await upsertAccount({
      profileId: session.profileId,
      tenantId: session.scope.tenantId,
      platform: 'line',
      platformAccountRef: connected.platformAccountRef,
      displayName: connected.displayName,
      username: connected.credential.extra?.basicId || null,
      status: 'active',
      capabilities: {
        ...adapter.capabilities,
        inbox: true,
      } as unknown as Record<string, unknown>,
      credential: connected.credential,
    });

    revalidatePath('/channels');
    return {
      ok: true,
      message: `Connected ${connected.displayName ?? 'LINE'}. Copy the webhook URL into LINE Developers Console → Messaging API → Webhook URL, then click Verify and enable Use webhook.`,
    };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function disconnectLineAccount(accountId: string): Promise<ActionState> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    await markDisconnected(account.id);
    revalidatePath('/channels');
    return { ok: true, message: 'Disconnected. The LINE credential was removed.' };
  } catch (error) {
    return { error: describe(error) };
  }
}
