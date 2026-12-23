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
  saveInstagramWebhookSubscription,
  saveOAuthApp,
  setAccountDestination,
  storeCredential,
  toConnectApp,
  upsertAccount,
} from '@relay/core';
import {
  INSTAGRAM_DEFAULT_SCOPES,
  instagramWebhookFields,
  readPendingInstagramAccounts,
  resolve,
} from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { OAUTH_STATE_COOKIE } from '@/lib/oauth';

export interface InstagramAppFormState {
  ok?: boolean;
  error?: string;
  message?: string;
}

function normalizeLoginMode(value: unknown): 'unified' | 'instagram' {
  return String(value ?? '').toLowerCase() === 'instagram' ? 'instagram' : 'unified';
}

export async function saveInstagramApp(
  _prev: InstagramAppFormState,
  formData: FormData
): Promise<InstagramAppFormState> {
  const session = await requireSession();
  try {
    const loginMode = normalizeLoginMode(formData.get('loginMode'));
    const configId = String(formData.get('configId') ?? '').trim();
    if (loginMode === 'unified') {
      if (!configId) {
        return {
          error:
            'Unified Login needs a Facebook Login for Business Configuration ID from Meta App Dashboard → Facebook Login for Business → Configurations.',
        };
      }
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(configId)) {
        return { error: 'Enter a valid Facebook Login for Business Configuration ID.' };
      }
    }

    const existingIg = await getOAuthAppSecret(session.scope.tenantId, 'instagram').catch(
      () => null
    );
    const facebookApp =
      loginMode === 'unified'
        ? await getOAuthAppSecret(session.scope.tenantId, 'facebook').catch(() => null)
        : null;

    const inputClientId = String(formData.get('clientId') ?? '').trim();
    const inputClientSecret = String(formData.get('clientSecret') ?? '').trim();
    const inputRedirect = String(formData.get('redirectUri') ?? '').trim();
    const inputScopes = String(formData.get('scopes') ?? '').trim();

    // Unified Login reuses the Meta App ID/Secret. When left blank, prefer the
    // existing Facebook app credentials, then the stored Instagram app row.
    const clientId =
      loginMode === 'unified'
        ? inputClientId ||
          facebookApp?.clientId ||
          existingIg?.clientId ||
          process.env.INSTAGRAM_APP_ID ||
          process.env.FACEBOOK_APP_ID ||
          ''
        : inputClientId;
    const clientSecret =
      loginMode === 'unified'
        ? inputClientSecret ||
          facebookApp?.clientSecret ||
          existingIg?.clientSecret ||
          process.env.INSTAGRAM_APP_SECRET ||
          process.env.FACEBOOK_APP_SECRET ||
          ''
        : inputClientSecret;
    const redirectUri =
      inputRedirect ||
      existingIg?.redirectUri ||
      (process.env.APP_URL ?? '').replace(/\/+$/, '') +
        '/api/v1/connect/instagram/callback';

    if (!clientId || !clientSecret) {
      return {
        error:
          loginMode === 'unified'
            ? 'Enter the Meta App ID and App Secret (or save your Facebook app first so they can be reused).'
            : 'Enter the Instagram App ID and Instagram App Secret.',
      };
    }

    await saveOAuthApp(session.scope.tenantId, 'instagram', {
      clientId,
      clientSecret,
      redirectUri,
      scopes: loginMode === 'instagram' ? inputScopes || INSTAGRAM_DEFAULT_SCOPES.join(',') : null,
      configId: loginMode === 'unified' ? configId : null,
      loginMode,
    });
    revalidatePath('/channels');
    return {
      ok: true,
      message:
        loginMode === 'unified'
          ? 'Instagram Unified Login saved (Meta App credentials + Configuration ID).'
          : 'Instagram Login app saved.',
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Could not save the Instagram app.',
    };
  }
}

export async function removeInstagramApp(): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    await deleteOAuthApp(session.scope.tenantId, 'instagram');
    revalidatePath('/channels');
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not remove the app.',
    };
  }
}

export async function instagramAppState(): Promise<{
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
  configId?: string | null;
  loginMode?: string | null;
}> {
  const session = await requireSession();
  const app = await getOAuthApp(session.scope.tenantId, 'instagram');
  return app
    ? {
        configured: true,
        clientId: app.clientId,
        redirectUri: app.redirectUri,
        configId: app.configId,
        loginMode: app.loginMode,
      }
    : { configured: false };
}

export async function connectInstagram(): Promise<{ ok: boolean; url?: string; error?: string }> {
  const session = await requireSession();
  if (!session.profileId) {
    return { ok: false, error: 'Create a profile before connecting a channel.' };
  }

  try {
    const adapter = resolve('instagram');
    const app = await getOAuthAppSecret(session.scope.tenantId, 'instagram').catch(() => null);
    const envConfigured = Boolean(
      process.env.INSTAGRAM_APP_ID &&
        process.env.INSTAGRAM_APP_SECRET &&
        process.env.INSTAGRAM_REDIRECT_URI
    );
    if (!app && !envConfigured) {
      return {
        ok: false,
        error: 'Save the Instagram app in Channels → Instagram first.',
      };
    }
    const unified = app?.loginMode === 'unified' || (!app?.loginMode && Boolean(app?.configId));
    if (unified && !app?.configId) {
      return {
        ok: false,
        error:
          'Unified Login needs a Facebook Login for Business Configuration ID. Edit the Instagram app and add it.',
      };
    }

    const start = await adapter.connect.start(
      { profileId: session.profileId, app: toConnectApp(app) },
      {}
    );
    if (start.kind !== 'redirect') {
      return { ok: false, error: 'Instagram returned an unexpected connect step.' };
    }

    await recordConnectAttempt({
      profileId: session.profileId,
      platform: 'instagram',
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
      error: error instanceof Error ? error.message : 'Could not start Instagram.',
    };
  }
}

/** List Instagram accounts discovered for a pending Unified Login connection. */
export async function listInstagramAccountsForAccount(pendingAccountId: string): Promise<{
  ok: boolean;
  accounts?: Array<{ id: string; username: string; name?: string }>;
  error?: string;
}> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, pendingAccountId);
    if (account.platform !== 'instagram') {
      return { ok: false, error: 'That account is not an Instagram connection.' };
    }
    if (!account.platformAccountRef.endsWith(':unselected')) {
      return { ok: false, error: 'That Instagram connection already has selected accounts.' };
    }
    const credential = await readCredential(account.id);
    const accounts = readPendingInstagramAccounts(credential);
    return {
      ok: true,
      accounts: accounts.map((entry) => ({
        id: entry.id,
        username: entry.username,
        ...(entry.name ? { name: entry.name } : {}),
      })),
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not list Instagram accounts.',
    };
  }
}

/** Activate one discovered Instagram account, storing the System User token securely. */
export async function selectInstagramAccount(
  pendingAccountId: string,
  igAccountId: string
): Promise<{ ok: boolean; warning?: string; error?: string }> {
  const session = await requireSession();
  if (!session.profileId) return { ok: false, error: 'No profile yet.' };
  try {
    const pending = await getAccount(session.scope, pendingAccountId);
    if (pending.platform !== 'instagram') {
      return { ok: false, error: 'That account is not an Instagram connection.' };
    }
    if (!pending.platformAccountRef.endsWith(':unselected')) {
      return { ok: false, error: 'That Instagram connection is not awaiting account selection.' };
    }
    const pendingCredential = await readCredential(pending.id);
    const accounts = readPendingInstagramAccounts(pendingCredential);
    const target = accounts.find((entry) => entry.id === String(igAccountId));
    if (!target) {
      return { ok: false, error: 'That Instagram account was not shared in this business login.' };
    }

    const credential = {
      token: pendingCredential.token,
      refreshToken: pendingCredential.refreshToken,
      accountRef: target.id,
      expiresAt: pendingCredential.expiresAt,
      extra: {
        ...(pendingCredential.extra ?? {}),
        instagramLoginFlow: 'unified',
        instagramUserId: target.id,
        instagramUsername: target.username,
        ...(target.name ? { instagramDisplayName: target.name } : {}),
      },
    };
    const displayName =
      target.name?.trim() ||
      (target.username ? `@${target.username}` : `Instagram account ${target.id}`);
    const adapter = resolve('instagram');
    const existing = await findAccountByPlatformRef('instagram', target.id);
    let accountId: string;
    if (existing) {
      if (
        existing.tenantId !== session.scope.tenantId ||
        existing.profileId !== session.profileId
      ) {
        return {
          ok: false,
          error: 'That Instagram account is already connected to another workspace.',
        };
      }
      await setAccountDestination(existing.id, {
        platformAccountRef: target.id,
        displayName,
        username: target.username || null,
        status: 'active',
      });
      await storeCredential(existing.id, credential);
      accountId = existing.id;
    } else {
      const created = await upsertAccount({
        profileId: session.profileId,
        tenantId: session.scope.tenantId,
        platform: 'instagram',
        platformAccountRef: target.id,
        displayName,
        username: target.username || null,
        status: 'active',
        capabilities: adapter.capabilities as unknown as Record<string, unknown>,
        credential,
      });
      accountId = created.id;
    }

    let warning: string | undefined;
    const fields = instagramWebhookFields();
    try {
      const subscribed = await adapter.connect.subscribe?.(
        {
          id: accountId,
          platform: 'instagram',
          platformAccountRef: target.id,
          displayName,
        },
        credential
      );
      await saveInstagramWebhookSubscription({
        accountId,
        tenantId: session.scope.tenantId,
        igUserId: target.id,
        fields,
        status: subscribed?.subscribed ? 'subscribed' : 'degraded',
        lastError: subscribed?.subscribed ? null : 'Meta did not confirm the webhook subscription.',
      });
      if (!subscribed?.subscribed) {
        warning = 'Account connected, but Meta did not confirm the webhook subscription.';
      }
    } catch (error) {
      warning = `Account connected, but webhook subscription failed: ${
        error instanceof Error ? error.message : 'unknown error'
      }`;
      await saveInstagramWebhookSubscription({
        accountId,
        tenantId: session.scope.tenantId,
        igUserId: target.id,
        fields,
        status: 'degraded',
        lastError: warning,
      }).catch(() => undefined);
    }

    revalidatePath('/channels');
    revalidatePath('/publish');
    return { ok: true, ...(warning ? { warning } : {}) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not connect that Instagram account.',
    };
  }
}

/** Finish Unified Login account selection and remove the pending discovery row. */
export async function finishInstagramSelection(
  pendingAccountId: string
): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, pendingAccountId);
    if (account.platform !== 'instagram' || !account.platformAccountRef.endsWith(':unselected')) {
      return { ok: false, error: 'That account is not a pending Instagram selection.' };
    }
    await markDisconnected(pendingAccountId);
    revalidatePath('/channels');
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not finish selection.',
    };
  }
}

/** Subscribe (or repair) Meta webhooks for an active Instagram professional account. */
export async function subscribeInstagramWebhooks(
  accountId: string
): Promise<{ ok: boolean; message?: string; error?: string }> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'instagram') {
      return { ok: false, error: 'That account is not an Instagram connection.' };
    }
    if (account.status !== 'active' || account.platformAccountRef.endsWith(':unselected')) {
      return { ok: false, error: 'Select an active Instagram account first.' };
    }
    const credential = await readCredential(account.id);
    const adapter = resolve('instagram');
    const fields = instagramWebhookFields();
    if (fields.length === 0) {
      return { ok: false, error: 'Instagram comments and messages are both disabled.' };
    }
    try {
      const result = await adapter.connect.subscribe?.(
        {
          id: account.id,
          platform: 'instagram',
          platformAccountRef: account.platformAccountRef,
          displayName: account.displayName ?? undefined,
        },
        credential
      );
      if (!result?.subscribed) {
        throw new Error('Meta did not confirm the webhook subscription.');
      }
      await saveInstagramWebhookSubscription({
        accountId: account.id,
        tenantId: session.scope.tenantId,
        igUserId: account.platformAccountRef,
        fields,
        status: 'subscribed',
        lastError: null,
      });
      revalidatePath('/channels');
      return { ok: true, message: `Webhooks subscribed: ${fields.join(', ')}` };
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : 'Instagram webhook subscription failed.';
      await saveInstagramWebhookSubscription({
        accountId: account.id,
        tenantId: session.scope.tenantId,
        igUserId: account.platformAccountRef,
        fields,
        status: 'degraded',
        lastError: detail,
      }).catch(() => undefined);
      return { ok: false, error: detail };
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not subscribe Instagram webhooks.',
    };
  }
}

export async function disconnectInstagram(
  accountId: string
): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'instagram') {
      return { ok: false, error: 'That account is not an Instagram connection.' };
    }
    await markDisconnected(accountId);
    revalidatePath('/channels');
    revalidatePath('/publish');
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not disconnect Instagram.',
    };
  }
}
