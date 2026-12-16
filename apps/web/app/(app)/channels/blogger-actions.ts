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
} from '@relay/core';
import { listBloggerBlogs, resolve } from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { OAUTH_STATE_COOKIE } from '@/lib/oauth';

export interface BloggerAppFormState {
  ok?: boolean;
  error?: string;
  message?: string;
}

export interface BloggerRefreshState {
  ok?: boolean;
  error?: string;
  message?: string;
}

const BLOGGER_DEFAULT_SCOPES = 'https://www.googleapis.com/auth/blogger';

export async function saveBloggerApp(
  _prev: BloggerAppFormState,
  formData: FormData
): Promise<BloggerAppFormState> {
  const session = await requireSession();
  try {
    await saveOAuthApp(session.scope.tenantId, 'blogger', {
      clientId: String(formData.get('clientId') ?? '').trim(),
      clientSecret: String(formData.get('clientSecret') ?? '').trim(),
      redirectUri: String(formData.get('redirectUri') ?? '').trim(),
      scopes:
        String(formData.get('scopes') ?? '').trim() || BLOGGER_DEFAULT_SCOPES,
    });
    return { ok: true, message: 'Blogger Google application saved.' };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not save the application.' };
  }
}

export async function removeBloggerApp(): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    await deleteOAuthApp(session.scope.tenantId, 'blogger');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not remove it.' };
  }
}

export async function bloggerAppState(): Promise<{
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
}> {
  const session = await requireSession();
  const app = await getOAuthApp(session.scope.tenantId, 'blogger');
  return app
    ? { configured: true, clientId: app.clientId, redirectUri: app.redirectUri }
    : { configured: false };
}

export async function connectBlogger(): Promise<{ ok: boolean; url?: string; error?: string }> {
  const session = await requireSession();
  if (!session.profileId) {
    return { ok: false, error: 'Create a profile before connecting a channel.' };
  }

  try {
    const adapter = resolve('blogger');
    const app = await getOAuthAppSecret(session.scope.tenantId, 'blogger');
    const start = await adapter.connect.start(
      { profileId: session.profileId, app: toConnectApp(app) },
      {}
    );
    if (start.kind !== 'redirect') {
      return { ok: false, error: 'Blogger returned an unexpected connect step.' };
    }

    await recordConnectAttempt({
      profileId: session.profileId,
      platform: 'blogger',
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
      error: error instanceof Error ? error.message : 'Could not start Blogger.',
    };
  }
}

/** List blogs visible to the stored Google grant; does not activate one. */
export async function listBloggerBlogsForAccount(accountId: string): Promise<{
  ok: boolean;
  blogs?: Array<{ id: string; name: string; url: string }>;
  error?: string;
}> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'blogger') {
      return { ok: false, error: 'That account is not a Blogger connection.' };
    }
    const credential = await readCredential(account.id);
    const blogs = await listBloggerBlogs(credential);
    return { ok: true, blogs: blogs.map((blog) => ({ id: blog.id, name: blog.name, url: blog.url })) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not list Blogger blogs.',
    };
  }
}

/**
 * Activate the pending Blogger connection for one blog. The blog id is checked
 * against Google's list again so a tampered request cannot bind another blog.
 */
export async function selectBloggerBlog(
  accountId: string,
  blogId: string
): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'blogger') {
      return { ok: false, error: 'That account is not a Blogger connection.' };
    }
    const credential = await readCredential(account.id);
    const blogs = await listBloggerBlogs(credential);
    const blog = blogs.find((entry) => entry.id === String(blogId));
    if (!blog) return { ok: false, error: 'That blog is not available to this Google account.' };

    const existing = await findAccountByPlatformRef('blogger', blog.id);
    if (existing && existing.id !== accountId) {
      const sameOwner =
        existing.tenantId === session.scope.tenantId &&
        existing.profileId === session.profileId;
      if (sameOwner && existing.status !== 'active') {
        await setAccountDestination(existing.id, {
          platformAccountRef: blog.id,
          displayName: blog.name,
          username: blog.url || null,
          status: 'active',
        });
        await storeCredential(existing.id, { ...credential, accountRef: blog.id });
        await markDisconnected(accountId);
        revalidatePath('/channels');
        revalidatePath('/publish');
        return { ok: true };
      }
      return {
        ok: false,
        error: 'That blog is already connected. Choose another blog or disconnect the existing one.',
      };
    }

    await setAccountDestination(accountId, {
      platformAccountRef: blog.id,
      displayName: blog.name,
      username: blog.url || null,
      status: 'active',
    });
    await storeCredential(accountId, { ...credential, accountRef: blog.id });
    revalidatePath('/channels');
    revalidatePath('/publish');
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not select the blog.',
    };
  }
}

export async function refreshBloggerAccount(accountId: string): Promise<BloggerRefreshState> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'blogger') {
      return { error: 'That account is not a Blogger connection.' };
    }
    const credential = await readCredential(account.id);
    const adapter = resolve('blogger');
    const app = await getOAuthAppSecret(session.scope.tenantId, 'blogger').catch(() => null);
    if (!adapter.connect.refresh) return { error: 'Blogger cannot refresh this token.' };
    const refreshed = await adapter.connect.refresh(
      {
        id: account.id,
        platform: 'blogger',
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
    return {
      error: error instanceof Error ? error.message : 'Could not refresh the token.',
    };
  }
}

export async function disconnectBlogger(accountId: string): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    const account = await getAccount(session.scope, accountId);
    if (account.platform !== 'blogger') {
      return { ok: false, error: 'That account is not a Blogger connection.' };
    }
    await markDisconnected(accountId);
    revalidatePath('/channels');
    revalidatePath('/publish');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not disconnect.' };
  }
}
