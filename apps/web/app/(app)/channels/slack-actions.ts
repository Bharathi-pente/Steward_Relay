'use server';

import { cookies } from 'next/headers';
import { createHash } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import {
  deleteOAuthApp,
  getAccount,
  getOAuthApp,
  getOAuthAppSecret,
  markDisconnected,
  readCredential,
  recordConnectAttempt,
  saveOAuthApp,
  setAccountDestination,
  toConnectApp,
} from '@relay/core';
import { resolve } from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { OAUTH_STATE_COOKIE } from '@/lib/oauth';

export interface AppFormState {
  ok?: boolean;
  error?: string;
  message?: string;
}

export async function saveSlackApp(
  _prev: AppFormState,
  formData: FormData
): Promise<AppFormState> {
  const session = await requireSession();
  try {
    await saveOAuthApp(session.scope.tenantId, 'slack', {
      clientId: String(formData.get('clientId') ?? ''),
      clientSecret: String(formData.get('clientSecret') ?? ''),
      redirectUri: String(formData.get('redirectUri') ?? ''),
      scopes: String(formData.get('scopes') ?? '') || null,
    });
    return { ok: true, message: 'Slack application saved.' };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not save the application.' };
  }
}

export async function removeSlackApp(): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    await deleteOAuthApp(session.scope.tenantId, 'slack');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not remove it.' };
  }
}

export async function slackAppState(): Promise<{
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
}> {
  const session = await requireSession();
  const app = await getOAuthApp(session.scope.tenantId, 'slack');
  return app
    ? { configured: true, clientId: app.clientId, redirectUri: app.redirectUri }
    : { configured: false };
}

export async function connectSlack(): Promise<{ ok: boolean; url?: string; error?: string }> {
  const session = await requireSession();
  if (!session.profileId) {
    return { ok: false, error: 'Create a profile before connecting a channel.' };
  }

  try {
    const adapter = resolve('slack');
    const app = await getOAuthAppSecret(session.scope.tenantId, 'slack');
    const start = await adapter.connect.start(
      { profileId: session.profileId, app: toConnectApp(app) },
      {}
    );
    if (start.kind !== 'redirect') {
      return { ok: false, error: 'Slack returned an unexpected connect step.' };
    }

    await recordConnectAttempt({
      profileId: session.profileId,
      platform: 'slack',
      state: 'awaiting_selection',
      stateToken: createHash('sha256').update(start.state).digest('hex'),
      expiresAt: new Date(Date.now() + 10 * 60_000),
    });

    const store = await cookies();
    store.set(OAUTH_STATE_COOKIE, start.state, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 600,
      secure: (process.env.APP_URL ?? '').startsWith('https://'),
    });

    return { ok: true, url: start.url };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not start Slack.' };
  }
}

/** List channels for the pending workspace installation. */
export async function listSlackChannels(
  accountId: string
): Promise<{ ok: boolean; channels?: Array<{ id: string; name: string }>; error?: string }> {
  const session = await requireSession();
  try {
    await getAccount(session.scope, accountId);
    const credential = await readCredential(accountId);

    // Public channels only: `private_channel` requires the groups:read scope,
    // which the default bot install does not request. Asking for it when absent
    // makes Slack reject the whole call with `missing_scope`.
    const response = await fetch(
      'https://slack.com/api/conversations.list?types=public_channel&exclude_archived=true&limit=200',
      {
        headers: { authorization: `Bearer ${credential.token}` },
        signal: AbortSignal.timeout(15_000),
      }
    );
    const payload = (await response.json()) as {
      ok?: boolean;
      error?: string;
      needed?: string;
      provided?: string;
      channels?: Array<{ id: string; name: string }>;
    };
    if (!response.ok || !payload.ok) {
      const needed = payload.needed
        ? ` Add the "${payload.needed}" Bot Token Scope in Slack → OAuth & Permissions and reinstall the app.`
        : '';
      return {
        ok: false,
        error: `${payload.error ?? 'Slack refused the channel list.'}${needed}`,
      };
    }
    return {
      ok: true,
      channels: (payload.channels ?? []).map((channel) => ({
        id: channel.id,
        name: channel.name,
      })),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not list channels.' };
  }
}

export async function selectSlackChannel(
  accountId: string,
  channelId: string,
  channelName: string
): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    const teamId = account.platformAccountRef.split(':')[0] || 'unknown';
    const name = channelName.startsWith('#') ? channelName : `#${channelName}`;

    await setAccountDestination(accountId, {
      platformAccountRef: `${teamId}:${channelId}`,
      displayName: name,
      status: 'active',
    });
    revalidatePath('/channels');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not select channel.' };
  }
}

export async function disconnectSlack(
  accountId: string
): Promise<{ ok: boolean; error?: string }> {
  await requireSession();
  try {
    await markDisconnected(accountId);
    revalidatePath('/channels');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not disconnect.' };
  }
}
