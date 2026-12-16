'use server';

import { cookies } from 'next/headers';
import { createHash } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import {
  deleteOAuthApp,
  getAccount,
  getOAuthAppSecret,
  markDisconnected,
  readCredential,
  recordConnectAttempt,
  saveOAuthApp,
  storeCredential,
  toConnectApp,
} from '@relay/core';
import { resolve } from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { OAUTH_STATE_COOKIE } from '@/lib/oauth';

export interface YoutubeAppFormState {
  ok?: boolean;
  error?: string;
  message?: string;
}

export interface YoutubeRefreshState {
  ok?: boolean;
  error?: string;
  message?: string;
}

const YOUTUBE_DEFAULT_SCOPES =
  'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.force-ssl';

export async function saveYoutubeApp(
  _prev: YoutubeAppFormState,
  formData: FormData
): Promise<YoutubeAppFormState> {
  const session = await requireSession();

  try {
    await saveOAuthApp(session.scope.tenantId, 'youtube', {
      clientId: String(formData.get('clientId') ?? '').trim(),
      clientSecret: String(formData.get('clientSecret') ?? '').trim(),
      redirectUri: String(formData.get('redirectUri') ?? '').trim(),
      scopes: String(formData.get('scopes') ?? '').trim() || YOUTUBE_DEFAULT_SCOPES,
    });
    return { ok: true, message: 'Google application saved.' };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not save the application.' };
  }
}

export async function removeYoutubeApp(): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    await deleteOAuthApp(session.scope.tenantId, 'youtube');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not remove it.' };
  }
}

/** Start Google authorization with offline access so downloads/upload jobs can refresh. */
export async function connectYoutube(): Promise<{ ok: boolean; url?: string; error?: string }> {
  const session = await requireSession();

  if (!session.profileId) {
    return { ok: false, error: 'Create a profile before connecting a channel.' };
  }

  try {
    const adapter = resolve('youtube');
    const app = await getOAuthAppSecret(session.scope.tenantId, 'youtube');
    const start = await adapter.connect.start(
      { profileId: session.profileId, app: toConnectApp(app) },
      {}
    );

    if (start.kind !== 'redirect') {
      return { ok: false, error: 'YouTube returned an unexpected connect step.' };
    }

    await recordConnectAttempt({
      profileId: session.profileId,
      platform: 'youtube',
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
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not start YouTube.',
    };
  }
}

/** Refresh the Google access token now; uploads/long jobs will also refresh on 401. */
export async function refreshYoutubeAccount(accountId: string): Promise<YoutubeRefreshState> {
  const session = await requireSession();

  try {
    const account = await getAccount(session.scope, accountId);
    const credential = await readCredential(account.id);
    const adapter = resolve('youtube');
    const app = await getOAuthAppSecret(session.scope.tenantId, 'youtube').catch(() => null);

    if (!adapter.connect.refresh) {
      return { error: 'YouTube cannot refresh this token. Reconnect instead.' };
    }

    const refreshed = await adapter.connect.refresh(
      {
        id: account.id,
        platform: 'youtube',
        platformAccountRef: account.platformAccountRef,
        displayName: account.displayName ?? undefined,
      },
      credential,
      toConnectApp(app)
    );

    await storeCredential(account.id, refreshed);
    revalidatePath('/channels');
    return { ok: true, message: 'Google access token refreshed.' };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not refresh the token.' };
  }
}

export async function disconnectYoutube(accountId: string): Promise<{ ok: boolean; error?: string }> {
  await requireSession();
  try {
    await markDisconnected(accountId);
    revalidatePath('/channels');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not disconnect.' };
  }
}
