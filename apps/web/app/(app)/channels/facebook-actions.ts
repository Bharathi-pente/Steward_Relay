'use server';

import { cookies } from 'next/headers';
import { createHash } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import {
  deleteOAuthApp,
  findAccountByPlatformRef,
  getAccount,
  getOAuthApp,
  getOAuthAppSecret,
  markDisconnected,
  readCredential,
  recordConnectAttempt,
  saveOAuthApp,
  setAccountDestination,
  storeCredential,
  toConnectApp,
  upsertAccount,
} from '@relay/core';
import { readPendingFacebookPages, resolve } from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { OAUTH_STATE_COOKIE } from '@/lib/oauth';

export interface FacebookAppFormState {
  ok?: boolean;
  error?: string;
  message?: string;
}

const FACEBOOK_DEFAULT_SCOPES =
  'pages_show_list,pages_read_engagement,pages_manage_posts';

export async function saveFacebookApp(
  _prev: FacebookAppFormState,
  formData: FormData
): Promise<FacebookAppFormState> {
  const session = await requireSession();
  try {
    await saveOAuthApp(session.scope.tenantId, 'facebook', {
      clientId: String(formData.get('clientId') ?? '').trim(),
      clientSecret: String(formData.get('clientSecret') ?? '').trim(),
      redirectUri: String(formData.get('redirectUri') ?? '').trim(),
      scopes:
        String(formData.get('scopes') ?? '').trim() || FACEBOOK_DEFAULT_SCOPES,
    });
    return { ok: true, message: 'Facebook Meta application saved.' };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not save the application.' };
  }
}

export async function removeFacebookApp(): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    await deleteOAuthApp(session.scope.tenantId, 'facebook');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not remove it.' };
  }
}

export async function facebookAppState(): Promise<{
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
}> {
  const session = await requireSession();
  const app = await getOAuthApp(session.scope.tenantId, 'facebook');
  return app
    ? { configured: true, clientId: app.clientId, redirectUri: app.redirectUri }
    : { configured: false };
}

export async function connectFacebook(): Promise<{ ok: boolean; url?: string; error?: string }> {
  const session = await requireSession();
  if (!session.profileId) {
    return { ok: false, error: 'Create a profile before connecting a channel.' };
  }

  try {
    const adapter = resolve('facebook');
    const app = await getOAuthAppSecret(session.scope.tenantId, 'facebook');
    const start = await adapter.connect.start(
      { profileId: session.profileId, app: toConnectApp(app) },
      {}
    );
    if (start.kind !== 'redirect') {
      return { ok: false, error: 'Facebook returned an unexpected connect step.' };
    }

    await recordConnectAttempt({
      profileId: session.profileId,
      platform: 'facebook',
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
      error: error instanceof Error ? error.message : 'Could not start Facebook.',
    };
  }
}

/** List discovered Pages for a pending Facebook connection; tokens never leave the server. */
export async function listFacebookPagesForAccount(accountId: string): Promise<{
  ok: boolean;
  pages?: Array<{ id: string; name: string; pictureUrl?: string; tasks: string[] }>;
  error?: string;
}> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'facebook') {
      return { ok: false, error: 'That account is not a Facebook connection.' };
    }
    const credential = await readCredential(account.id);
    const pages = readPendingFacebookPages(credential);
    return {
      ok: true,
      pages: pages.map((page) => ({
        id: page.id,
        name: page.name,
        ...(page.pictureUrl ? { pictureUrl: page.pictureUrl } : {}),
        tasks: page.tasks,
      })),
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not list Facebook Pages.',
    };
  }
}

/** Activate or refresh one selected Facebook Page as its own Relay account. */
export async function selectFacebookPage(
  accountId: string,
  pageId: string
): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    const pending = await getAccount(session.scope, accountId);
    if (pending.platform !== 'facebook') {
      return { ok: false, error: 'That account is not a Facebook connection.' };
    }
    const credential = await readCredential(pending.id);
    const pages = readPendingFacebookPages(credential);
    const page = pages.find((entry) => entry.id === String(pageId));
    if (!page) return { ok: false, error: 'That Page is not available to this Facebook account.' };

    const pageCredential = {
      token: page.accessToken,
      accountRef: page.id,
      extra: {
        pageId: page.id,
        pageName: page.name,
        pageTasks: JSON.stringify(page.tasks),
        facebookUserId: credential.extra?.facebookUserId ?? '',
        graphVersion: credential.extra?.graphVersion ?? '',
      },
    };

    const existing = await findAccountByPlatformRef('facebook', page.id);
    if (existing) {
      if (
        existing.tenantId !== session.scope.tenantId ||
        existing.profileId !== session.profileId
      ) {
        return {
          ok: false,
          error: 'That Facebook Page is already connected to another workspace.',
        };
      }
      await setAccountDestination(existing.id, {
        platformAccountRef: page.id,
        displayName: page.name,
        username: page.id,
        status: 'active',
      });
      await storeCredential(existing.id, pageCredential);
    } else {
      const adapter = resolve('facebook');
      await upsertAccount({
        profileId: session.profileId!,
        tenantId: session.scope.tenantId,
        platform: 'facebook',
        platformAccountRef: page.id,
        displayName: page.name,
        username: page.id,
        status: 'active',
        capabilities: adapter.capabilities as unknown as Record<string, unknown>,
        credential: pageCredential,
      });
    }

    revalidatePath('/channels');
    revalidatePath('/publish');
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not select the Facebook Page.',
    };
  }
}

/** Finish Page selection and remove the pending discovery credential. */
export async function finishFacebookSelection(accountId: string): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'facebook' || !account.platformAccountRef.endsWith(':unselected')) {
      return { ok: false, error: 'That account is not a pending Facebook selection.' };
    }
    await markDisconnected(accountId);
    revalidatePath('/channels');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not finish selection.' };
  }
}

export async function disconnectFacebook(accountId: string): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'facebook') {
      return { ok: false, error: 'That account is not a Facebook connection.' };
    }
    await markDisconnected(accountId);
    revalidatePath('/channels');
    revalidatePath('/publish');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not disconnect.' };
  }
}
