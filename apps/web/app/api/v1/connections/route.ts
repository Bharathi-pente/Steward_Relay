import { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import {
  completeConnectAttempt,
  failConnectAttempt,
  getConnectAttempt,
  getOAuthAppSecret,
  recordConnectAttempt,
  toConnectApp,
  upsertAccount,
} from '@relay/core';
import { resolve } from '@relay/adapters';
import { handler } from '@/lib/api-handler';
import { oauthStateCookie } from '@/lib/oauth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Start a connect. The response shape is the adapter's: a redirect URL, a code
 * with instructions, or a selection step. The UI renders from that, never from
 * a channel name.
 *
 * For a redirect flow the state is stored **hashed**, and the raw value is both
 * sent inside the authorization URL and set as an HttpOnly cookie. A callback
 * must then match the hash *and* present the cookie, so a leaked URL alone
 * cannot complete a connection.
 */
export const POST = handler(
  async (request: NextRequest, scope) => {
    const body = (await request.json()) as {
      profileId?: string;
      platform?: string;
      redirectUrl?: string;
      oauthAppId?: string;
    };

    if (!body.profileId || !body.platform) {
      throw Object.assign(new Error('profileId and platform are required.'), {
        status: 400,
        code: 'validation',
      });
    }

    const adapter = resolve(body.platform);

    // A tenant that stored its own OAuth application uses it; otherwise the
    // adapter falls back to its environment configuration.
    const app = await getOAuthAppSecret(scope.tenantId, body.platform).catch(() => null);

    const start = await adapter.connect.start(
      { profileId: body.profileId, redirectUrl: body.redirectUrl, app: toConnectApp(app) },
      { oauthAppId: body.oauthAppId }
    );

    const isRedirect = start.kind === 'redirect';
    const stateHash = isRedirect
      ? createHash('sha256').update(start.state).digest('hex')
      : undefined;

    const attemptId = await recordConnectAttempt({
      profileId: body.profileId,
      platform: body.platform,
      state: isRedirect
        ? 'awaiting_selection'
        : start.kind === 'code'
          ? 'awaiting_code'
          : 'awaiting_selection',
      instructions: start.kind === 'code' ? start.instructions : undefined,
      stateToken: stateHash,
      // An OAuth round trip is short; ten minutes is generous and limits a
      // stale state's life.
      expiresAt: new Date(
        start.kind === 'code' ? start.expiresAt : Date.now() + (isRedirect ? 10 : 30) * 60_000
      ),
    });

    const payload = { attemptId, ...start };

    if (!isRedirect) return payload;

    const secure = (process.env.APP_URL ?? '').startsWith('https://');
    return Response.json(
      { data: payload },
      { headers: { 'set-cookie': oauthStateCookie(start.state, secure) } }
    );
  },
  'accounts',
  { write: true }
);


/**
 * Finish a code flow. Any token the operator pasted arrives here and is sealed
 * immediately; it is never returned again.
 */
export const PATCH = handler(
  async (request: NextRequest, scope) => {
    const body = (await request.json()) as {
      attemptId?: string;
      platform?: string;
      profileId?: string;
      payload?: unknown;
    };

    if (!body.attemptId || !body.platform || !body.profileId) {
      throw Object.assign(new Error('attemptId, platform and profileId are required.'), {
        status: 400,
        code: 'validation',
      });
    }

    const adapter = resolve(body.platform);

    try {
      const connected = await adapter.connect.complete(
        { profileId: body.profileId },
        body.payload ?? {}
      );

      const account = await upsertAccount({
        profileId: body.profileId,
        tenantId: scope.tenantId,
        platform: body.platform,
        platformAccountRef: connected.platformAccountRef,
        displayName: connected.displayName,
        status: 'active',
        capabilities: adapter.capabilities as unknown as Record<string, unknown>,
        credential: {
          token: connected.credential.token,
          accountRef: connected.platformAccountRef,
          expiresAt: connected.credential.expiresAt,
        },
      });

      await completeConnectAttempt(body.attemptId, account.id);

      // The credential goes no further than this call.
      return { account: { ...account, credential: undefined } };
    } catch (error) {
      await failConnectAttempt(
        body.attemptId,
        'connect_failed',
        error instanceof Error ? error.message : 'Connect failed'
      );
      throw error;
    }
  },
  'accounts',
  { write: true }
);
