'use server';

import { cookies } from 'next/headers';
import { createHash } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import {
  deleteOAuthApp,
  getAccount,
  getOAuthApp,
  getOAuthAppSecret,
  listAccounts,
  markDisconnected,
  readCredential,
  recordConnectAttempt,
  saveOAuthApp,
  saveOAuthAppBotToken,
  setAccountDestination,
  storeCredential,
  toConnectApp,
} from '@relay/core';
import { resolve } from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { OAUTH_STATE_COOKIE } from '@/lib/oauth';

export interface DiscordAppFormState {
  ok?: boolean;
  error?: string;
  message?: string;
}

export async function saveDiscordApp(
  _prev: DiscordAppFormState,
  formData: FormData
): Promise<DiscordAppFormState> {
  const session = await requireSession();
  try {
    await saveOAuthApp(session.scope.tenantId, 'discord', {
      clientId: String(formData.get('clientId') ?? ''),
      clientSecret: String(formData.get('clientSecret') ?? ''),
      redirectUri: String(formData.get('redirectUri') ?? ''),
      scopes: 'bot identify guilds',
    });
    return { ok: true, message: 'Discord application saved.' };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not save the application.' };
  }
}

/**
 * Save the operator bot token from the Channels UI. It is sealed with the
 * tenant app and applied to existing Discord accounts so changing it does not
 * require a reconnect.
 */
export async function saveDiscordBotToken(
  _prev: DiscordAppFormState,
  formData: FormData
): Promise<DiscordAppFormState> {
  const session = await requireSession();
  const token = String(formData.get('botToken') ?? '').trim();
  if (!token) return { error: 'Paste the Discord bot token.' };

  try {
    await saveOAuthAppBotToken(session.scope.tenantId, 'discord', token);

    if (session.profileId) {
      const accounts = await listAccounts(session.scope, session.profileId);
      for (const account of accounts.filter((entry) => entry.platform === 'discord')) {
        try {
          const credential = await readCredential(account.id);
          await storeCredential(account.id, { token, accountRef: credential.accountRef });
        } catch {
          /* a pending account without a credential gets one on reconnect */
        }
      }
    }

    revalidatePath('/channels');
    return { ok: true, message: 'Bot token saved.' };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not save the bot token.' };
  }
}

export async function removeDiscordApp(): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    await deleteOAuthApp(session.scope.tenantId, 'discord');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not remove it.' };
  }
}

export async function connectDiscord(): Promise<{ ok: boolean; url?: string; error?: string }> {
  const session = await requireSession();
  if (!session.profileId) {
    return { ok: false, error: 'Create a profile before connecting a channel.' };
  }

  try {
    const adapter = resolve('discord');
    const app = await getOAuthAppSecret(session.scope.tenantId, 'discord');
    const start = await adapter.connect.start(
      { profileId: session.profileId, app: toConnectApp(app) },
      {}
    );
    if (start.kind !== 'redirect') {
      return { ok: false, error: 'Discord returned an unexpected connect step.' };
    }

    await recordConnectAttempt({
      profileId: session.profileId,
      platform: 'discord',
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
    return { ok: false, error: error instanceof Error ? error.message : 'Could not start Discord.' };
  }
}

/**
 * Resolve the bot token for a guild. Disconnecting deletes the account
 * credential, so re-selecting a channel falls back to the operator token saved
 * in the Discord app instead of forcing a full OAuth round-trip.
 */
async function discordTokenFor(tenantId: string, accountId: string): Promise<string | null> {
  try {
    const credential = await readCredential(accountId);
    if (credential.token) return credential.token;
  } catch {
    /* disconnected accounts have no credential */
  }

  const app = await getOAuthAppSecret(tenantId, 'discord').catch(() => null);
  return app?.botToken ?? process.env.DISCORD_BOT_TOKEN ?? null;
}

export async function listDiscordChannels(
  accountId: string
): Promise<{ ok: boolean; channels?: Array<{ id: string; name: string }>; error?: string }> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    const guildId = account.platformAccountRef.split(':')[0] || '';
    if (!guildId) return { ok: false, error: 'This connection has no server id.' };

    const token = await discordTokenFor(session.scope.tenantId, accountId);
    if (!token) {
      return { ok: false, error: 'Discord bot token is not set. Add it in Channels → Discord.' };
    }

    const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}/channels`, {
      headers: { authorization: `Bot ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      return { ok: false, error: `Discord refused the channel list (${response.status}).` };
    }

    const channels = (await response.json()) as Array<{ id: string; name: string; type: number }>;
    return {
      ok: true,
      channels: channels
        .filter((channel) => channel.type === 0 || channel.type === 5)
        .map((channel) => ({ id: channel.id, name: channel.name })),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not list channels.' };
  }
}

export async function selectDiscordChannel(
  accountId: string,
  channelId: string,
  channelName: string
): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    const guildId = account.platformAccountRef.split(':')[0] || 'unknown';
    const name = channelName.startsWith('#') ? channelName : `#${channelName}`;

    const token = await discordTokenFor(session.scope.tenantId, accountId);
    if (!token) {
      return { ok: false, error: 'Discord bot token is not set. Add it in Channels → Discord.' };
    }

    await setAccountDestination(accountId, {
      platformAccountRef: `${guildId}:${channelId}`,
      displayName: name,
      status: 'active',
    });
    await storeCredential(accountId, { token, accountRef: guildId });
    revalidatePath('/channels');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not select channel.' };
  }
}

export async function disconnectDiscord(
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
