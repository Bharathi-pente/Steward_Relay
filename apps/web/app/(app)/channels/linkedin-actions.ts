'use server';

import { cookies } from 'next/headers';
import { createHash } from 'node:crypto';
import {
  deleteOAuthApp,
  getOAuthApp,
  getOAuthAppSecret,
  markDisconnected,
  recordConnectAttempt,
  saveOAuthApp,
  toConnectApp,
} from '@relay/core';
import { resolve } from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { OAUTH_STATE_COOKIE } from '@/lib/oauth';

/** Save the workspace's LinkedIn application. The secret is sealed server-side. */
export interface LinkedInAppFormState {
  ok?: boolean;
  error?: string;
  message?: string;
}

export async function saveLinkedInApp(
  _prev: LinkedInAppFormState,
  formData: FormData
): Promise<LinkedInAppFormState> {
  const session = await requireSession();

  try {
    await saveOAuthApp(session.scope.tenantId, 'linkedin', {
      clientId: String(formData.get('clientId') ?? ''),
      clientSecret: String(formData.get('clientSecret') ?? ''),
      redirectUri: String(formData.get('redirectUri') ?? ''),
      scopes: String(formData.get('scopes') ?? '') || null,
    });

    return { ok: true, message: 'LinkedIn application saved.' };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not save the application.' };
  }
}

export async function removeLinkedInApp(): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    await deleteOAuthApp(session.scope.tenantId, 'linkedin');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not remove it.' };
  }
}

/** What the UI is allowed to see: credentials minus the secret. */
export async function linkedInAppState(): Promise<{
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
}> {
  const session = await requireSession();
  const app = await getOAuthApp(session.scope.tenantId, 'linkedin');
  return app
    ? { configured: true, clientId: app.clientId, redirectUri: app.redirectUri }
    : { configured: false };
}

/**
 * Start the LinkedIn OAuth flow.
 *
 * The adapter builds the authorization URL and generates the state; this action
 * stores the state's hash on the attempt and binds the flow to this browser with
 * an HttpOnly cookie. The browser is then sent to LinkedIn.
 */
export async function connectLinkedIn(): Promise<{
  ok: boolean;
  url?: string;
  error?: string;
}> {
  const session = await requireSession();

  if (!session.profileId) {
    return { ok: false, error: 'Create a profile before connecting a channel.' };
  }

  try {
    const adapter = resolve('linkedin');

    // The tenant's own application, stored in Relay — no environment or restart.
    const app = await getOAuthAppSecret(session.scope.tenantId, 'linkedin');

    const start = await adapter.connect.start(
      { profileId: session.profileId, app: toConnectApp(app) },
      {}
    );

    if (start.kind !== 'redirect') {
      return { ok: false, error: 'LinkedIn returned an unexpected connect step.' };
    }

    await recordConnectAttempt({
      profileId: session.profileId,
      platform: 'linkedin',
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
    // Configuration errors are actionable; say which variable is missing.
    return { ok: false, error: error instanceof Error ? error.message : 'Could not start LinkedIn.' };
  }
}

/** Local disconnect: the sealed token is deleted with the account's credentials. */
export async function disconnectLinkedIn(accountId: string): Promise<{
  ok: boolean;
  error?: string;
}> {
  await requireSession();

  try {
    await markDisconnected(accountId);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not disconnect.' };
  }
}
