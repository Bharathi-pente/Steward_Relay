'use server';

import { cookies } from 'next/headers';
import { createHash } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import {
  config,
  deleteOAuthApp,
  findAccountByPlatformRef,
  getAccount,
  getOAuthApp,
  getOAuthAppSecret,
  markDisconnected,
  publicBaseUrl,
  readCredential,
  recordConnectAttempt,
  saveFacebookPageSubscription,
  saveOAuthApp,
  setAccountDestination,
  storeCredential,
  toConnectApp,
  upsertAccount,
} from '@relay/core';
import {
  readPendingFacebookPages,
  resolve,
  syncFacebookAppSubscriptions,
  syncFacebookPageSubscriptions,
} from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { OAUTH_STATE_COOKIE } from '@/lib/oauth';

export interface FacebookAppFormState {
  ok?: boolean;
  error?: string;
  message?: string;
}

const FACEBOOK_DEFAULT_SCOPES =
  'pages_show_list,pages_read_engagement,pages_manage_posts,pages_manage_metadata,pages_messaging,pages_read_user_content,pages_manage_engagement';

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
    if (!app) {
      return { ok: false, error: 'Add and save the Meta application before connecting Facebook.' };
    }

    // Reconnecting an existing Page must request the Messenger/comment scopes
    // as well as the publishing scopes, even if the app was saved before those
    // capabilities were enabled in Relay.
    const requiredScopes = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];
    if (config.FACEBOOK_MESSAGING_ENABLED !== 'false') {
      requiredScopes.push('pages_messaging', 'pages_manage_metadata');
    }
    if (config.FACEBOOK_COMMENTS_ENABLED !== 'false') {
      requiredScopes.push('pages_read_user_content', 'pages_manage_engagement', 'pages_manage_metadata');
    }
    const storedScopes = (app.scopes ?? '')
      .split(',')
      .map((scope) => scope.trim())
      .filter(Boolean);
    const mergedScopes = [...new Set([...storedScopes, ...requiredScopes])];
    if (mergedScopes.length !== storedScopes.length) {
      await saveOAuthApp(session.scope.tenantId, 'facebook', {
        clientId: app.clientId,
        clientSecret: app.clientSecret,
        redirectUri: app.redirectUri,
        scopes: mergedScopes.join(','),
      });
      app.scopes = mergedScopes.join(',');
    }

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

/**
 * Check the Page's Meta webhook subscriptions and merge in the fields Relay
 * needs for Messenger and public post comments. Existing fields are preserved.
 */
export async function repairFacebookWebhooks(
  accountId: string
): Promise<{ ok: boolean; message?: string; error?: string }> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'facebook') {
      return { ok: false, error: 'That account is not a Facebook connection.' };
    }
    const pageId = account.platformAccountRef ?? '';
    if (!pageId || pageId.includes(':')) {
      return { ok: false, error: 'Select an active Facebook Page before repairing webhooks.' };
    }
    if (account.status !== 'active') {
      return { ok: false, error: 'Connect the Facebook Page before repairing webhooks.' };
    }

    const credential = await readCredential(account.id);
    const app = await getOAuthAppSecret(session.scope.tenantId, 'facebook').catch(() => null);
    if (!app) {
      return { ok: false, error: 'Save the Meta application in Channels → Facebook first.' };
    }
    const appSecret = app.clientSecret ?? config.FACEBOOK_APP_SECRET ?? '';
    const desiredFields: string[] = [];
    if (config.FACEBOOK_MESSAGING_ENABLED !== 'false') {
      desiredFields.push(
        'messages',
        'message_echoes',
        'message_deliveries',
        'message_reads',
        'messaging_postbacks',
        'messaging_optins',
        'messaging_referrals'
      );
    }
    if (config.FACEBOOK_COMMENTS_ENABLED !== 'false') {
      desiredFields.push('feed');
    }
    if (desiredFields.length === 0) {
      return { ok: false, error: 'Enable Messenger or comments before repairing webhooks.' };
    }
    const appDesiredFields = desiredFields.filter((field) =>
      [
        'messages',
        'messaging_postbacks',
        'message_echoes',
        'message_deliveries',
        'message_reads',
        'feed',
      ].includes(field)
    );

    const result = await syncFacebookPageSubscriptions({
      pageId,
      pageToken: credential.token,
      appSecret,
      appId: app.clientId,
      desiredFields,
    });

    let appResult: { active: boolean; fields: string[] } | null = null;
    let appError: string | null = null;
    try {
      const synced = await syncFacebookAppSubscriptions({
        appId: app.clientId,
        appSecret,
        callbackUrl: `${publicBaseUrl()}/api/webhooks/facebook`,
        verifyToken: config.FACEBOOK_WEBHOOK_VERIFY_TOKEN ?? '',
        desiredFields: appDesiredFields,
      });
      appResult = { active: synced.active, fields: synced.fields };
    } catch (error) {
      appError = error instanceof Error ? error.message : 'App-level webhook update failed.';
    }

    const problems: string[] = [];
    if (!result.subscribed) {
      problems.push(
        `Page is missing fields (current: ${result.fields.join(', ') || 'none'})`
      );
    }
    if (appError) {
      problems.push(`App-level webhook update failed: ${appError}`);
    } else if (
      !appResult?.active ||
      !appDesiredFields.every((field) => appResult.fields.includes(field))
    ) {
      problems.push(
        `App-level Page webhook is missing fields (current: ${
          appResult?.fields.join(', ') || 'none'
        }${appResult && !appResult.active ? ', inactive' : ''})`
      );
    }

    await saveFacebookPageSubscription({
      accountId: account.id,
      tenantId: session.scope.tenantId,
      pageId,
      fields: result.fields,
      status: problems.length === 0 ? 'subscribed' : 'degraded',
      lastError: problems.length === 0 ? null : problems.join('; '),
    });
    revalidatePath('/channels');
    if (problems.length > 0) {
      return { ok: false, error: problems.join('; ') };
    }
    return {
      ok: true,
      message: `Page webhooks verified: ${result.fields.join(', ')}. App-level Page webhook: ${
        appResult?.fields.join(', ') ?? 'none'
      }`,
    };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error ? error.message : 'Could not verify Facebook webhook subscriptions.',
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
