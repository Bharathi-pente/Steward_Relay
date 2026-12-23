'use server';

import { cookies } from 'next/headers';
import { createHash } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import {
  config,
  deleteOAuthApp,
  getAccount,
  getOAuthApp,
  getOAuthAppSecret,
  markDisconnected,
  readCredential,
  recordConnectAttempt,
  saveOAuthApp,
  toConnectApp,
} from '@relay/core';
import {
  THREADS_DEFAULT_SCOPES,
  THREADS_REPLY_SCOPES,
  resolve,
} from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { OAUTH_STATE_COOKIE } from '@/lib/oauth';

export interface ThreadsAppFormState {
  ok?: boolean;
  error?: string;
  message?: string;
}

function threadsRepliesEnabled(): boolean {
  return process.env.THREADS_REPLIES_ENABLED === 'true';
}

function requestedScopes(scopesText: string | null | undefined): string[] {
  const scopes = (scopesText ?? '')
    .split(/[\s,]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
  const base = scopes.length > 0 ? scopes : [...THREADS_DEFAULT_SCOPES];
  if (threadsRepliesEnabled()) {
    return [...new Set([...base, ...THREADS_REPLY_SCOPES])];
  }
  return [...new Set(base)];
}

export async function saveThreadsApp(
  _prev: ThreadsAppFormState,
  formData: FormData
): Promise<ThreadsAppFormState> {
  const session = await requireSession();
  try {
    const existing = await getOAuthAppSecret(session.scope.tenantId, 'threads').catch(() => null);
    const clientId = String(formData.get('clientId') ?? '').trim();
    const inputSecret = String(formData.get('clientSecret') ?? '').trim();
    const clientSecret = inputSecret || existing?.clientSecret || '';
    const redirectUri =
      String(formData.get('redirectUri') ?? '').trim() ||
      existing?.redirectUri ||
      `${(process.env.APP_URL ?? '').replace(/\/+$/, '')}/api/v1/connect/threads/callback`;
    const scopes = requestedScopes(
      String(formData.get('scopes') ?? '').trim() || existing?.scopes
    );
    if (!clientId || !clientSecret) {
      return { error: 'Enter the Threads App ID and Threads App Secret.' };
    }
    if (!/^https:\/\/[^\s]+$/i.test(redirectUri)) {
      return { error: 'The Threads redirect URI must be an https:// URL.' };
    }
    await saveOAuthApp(session.scope.tenantId, 'threads', {
      clientId,
      clientSecret,
      redirectUri,
      scopes: scopes.join(','),
    });
    revalidatePath('/channels');
    return { ok: true, message: 'Threads application saved.' };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not save the Threads application.' };
  }
}

export async function removeThreadsApp(): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    await deleteOAuthApp(session.scope.tenantId, 'threads');
    revalidatePath('/channels');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not remove the app.' };
  }
}

export async function threadsAppState(): Promise<{
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
  scopes?: string | null;
}> {
  const session = await requireSession();
  const app = await getOAuthApp(session.scope.tenantId, 'threads');
  return app
    ? {
        configured: true,
        clientId: app.clientId,
        redirectUri: app.redirectUri,
        scopes: app.scopes,
      }
    : { configured: false };
}

export async function connectThreads(): Promise<{ ok: boolean; url?: string; error?: string }> {
  const session = await requireSession();
  if (!session.profileId) {
    return { ok: false, error: 'Create a profile before connecting a channel.' };
  }
  try {
    const adapter = resolve('threads');
    const app = await getOAuthAppSecret(session.scope.tenantId, 'threads').catch(() => null);
    const envConfigured = Boolean(
      process.env.THREADS_APP_ID && process.env.THREADS_APP_SECRET
    );
    if (!app && !envConfigured) {
      return {
        ok: false,
        error: 'Save the Threads App ID and App Secret in Channels → Threads first.',
      };
    }
    const start = await adapter.connect.start(
      { profileId: session.profileId, app: toConnectApp(app) },
      {}
    );
    if (start.kind !== 'redirect') {
      return { ok: false, error: 'Threads returned an unexpected connect step.' };
    }
    await recordConnectAttempt({
      profileId: session.profileId,
      platform: 'threads',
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
    return { ok: false, error: error instanceof Error ? error.message : 'Could not start Threads.' };
  }
}

export async function disconnectThreads(accountId: string): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'threads') {
      return { ok: false, error: 'That account is not a Threads connection.' };
    }
    await markDisconnected(account.id);
    revalidatePath('/channels');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not disconnect Threads.' };
  }
}

export async function checkThreadsHealth(accountId: string): Promise<{
  ok: boolean;
  message?: string;
  error?: string;
}> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'threads') {
      return { ok: false, error: 'That account is not a Threads connection.' };
    }
    const credential = await readCredential(account.id);
    const health = await resolve('threads').connect.health(
      {
        id: account.id,
        platform: 'threads' as never,
        platformAccountRef: account.platformAccountRef,
        displayName: account.displayName ?? undefined,
      },
      credential
    );
    return {
      ok: health.tokenValid && health.canPost,
      message: health.tokenValid ? 'Threads token is valid.' : health.issues.join('; '),
      error: health.needsReconnect ? 'Reconnect the Threads profile.' : undefined,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Threads health check failed.' };
  }
}

void config;
