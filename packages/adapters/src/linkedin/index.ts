import crypto from 'node:crypto';
import {
  AuthExpired,
  PlatformLimitation,
  ProviderUnavailable,
  ValidationFailed,
  type Account,
  type AccountHealth,
  type AdapterCapabilities,
  type ConnectedAccount,
  type ConnectCtx,
  type ConnectRequest,
  type Credential,
  type PlatformAdapter,
  type PublishResult,
  type PostDraft,
  type PostTarget,
  type ResolvedMedia,
  type ValidationIssue,
} from '../types';

/**
 * LinkedIn — a publishing channel, not a chat channel.
 *
 * `w_member_social` publishes social actions; it does not grant private
 * messaging, so there is no inbox here and no inbound webhook. Anyone modelling
 * LinkedIn like Telegram will build something LinkedIn does not offer.
 *
 * Two provider facts shape the code:
 *   1. OAuth is a browser redirect with a single-use `state`.
 *   2. A successful post returns `201` **and** an `x-restli-id` header. A 201
 *      without that header proves nothing, so it is reported as `unknown`.
 */

const API = 'https://api.linkedin.com';
const OAUTH = 'https://www.linkedin.com/oauth/v2';

const TEXT_LIMIT = 3000;

export class LinkedInError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'LinkedInError';
  }
}

export interface LinkedInAppConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes?: string;
}

/**
 * Resolve the application credentials.
 *
 * The tenant's own app (stored in Relay and entered in the UI) wins; the
 * environment is only a fallback for deployments that configure it centrally.
 * Failing here with a specific variable name beats a 400 from LinkedIn later.
 */
export function appConfigFrom(ctx: ConnectCtx): LinkedInAppConfig {
  if (ctx.app?.clientId && ctx.app.clientSecret && ctx.app.redirectUri) {
    return {
      clientId: ctx.app.clientId,
      clientSecret: ctx.app.clientSecret,
      redirectUri: ctx.app.redirectUri,
      scopes: ctx.app.scopes,
    };
  }

  const clientId = process.env.LINKEDIN_CLIENT_ID;
  const clientSecret = process.env.LINKEDIN_CLIENT_SECRET;
  const redirectUri = process.env.LINKEDIN_REDIRECT_URI;

  if (!clientId || !clientSecret || !redirectUri) {
    throw new LinkedInError(
      'not_configured',
      400,
      'LinkedIn app credentials are not set. Add them in Channels → LinkedIn, or configure LINKEDIN_CLIENT_ID/SECRET/REDIRECT_URI.'
    );
  }

  return {
    clientId,
    clientSecret,
    redirectUri,
    scopes: process.env.LINKEDIN_SCOPES,
  };
}

export interface LinkedInTokenResponse {
  access_token: string;
  expires_in: number;
  scope?: string;
}

export interface LinkedInProfile {
  sub: string;
  name?: string;
  given_name?: string;
  family_name?: string;
  picture?: string;
  email?: string;
}

export function authorizeUrl(state: string, app: LinkedInAppConfig): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: app.clientId,
    redirect_uri: app.redirectUri,
    // `openid profile` identifies the member; email is not needed.
    scope: app.scopes ?? 'openid profile w_member_social',
    state,
  });
  return `${OAUTH}/authorization?${params.toString()}`;
}

/** Server-side code exchange. The secret never leaves this process. */
export async function exchangeCode(
  code: string,
  app: LinkedInAppConfig
): Promise<LinkedInTokenResponse> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: app.clientId,
    client_secret: app.clientSecret,
    redirect_uri: app.redirectUri,
  });

  let response: Response;
  try {
    response = await fetch(`${OAUTH}/accessToken`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new ProviderUnavailable(`LinkedIn is unreachable: ${(error as Error).message}`);
  }

  const text = await response.text();
  let payload: Record<string, unknown>;
  try {
    payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new ProviderUnavailable('LinkedIn returned a non-JSON token response.');
  }

  if (!response.ok) {
    throw new AuthExpired(
      String(payload['error_description'] ?? payload['error'] ?? 'LinkedIn refused the code.')
    );
  }

  const token = payload['access_token'];
  const expiresIn = Number(payload['expires_in']);

  if (typeof token !== 'string' || !token || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    // Never store a token whose lifetime we cannot state.
    throw new AuthExpired('LinkedIn returned an unusable token.');
  }

  return {
    access_token: token,
    expires_in: expiresIn,
    scope: typeof payload['scope'] === 'string' ? payload['scope'] : undefined,
  };
}

export async function fetchProfile(accessToken: string): Promise<LinkedInProfile> {
  let response: Response;
  try {
    response = await fetch(`${API}/v2/userinfo`, {
      headers: { authorization: `Bearer ${accessToken}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new ProviderUnavailable(`LinkedIn is unreachable: ${(error as Error).message}`);
  }

  if (response.status === 401) {
    throw new AuthExpired('That LinkedIn token was rejected. Reconnect the account.');
  }

  if (!response.ok) {
    throw new ProviderUnavailable(`LinkedIn rejected the profile request (${response.status}).`);
  }

  const profile = (await response.json()) as LinkedInProfile;
  if (typeof profile.sub !== 'string' || !profile.sub) {
    throw new ProviderUnavailable('LinkedIn returned no member identity.');
  }

  return profile;
}

export function authorUrn(memberRef: string): string {
  return `urn:li:person:${memberRef}`;
}

function displayName(profile: LinkedInProfile): string {
  const full = [profile.given_name, profile.family_name].filter(Boolean).join(' ').trim();
  return profile.name || full || `LinkedIn member ${profile.sub}`;
}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif']);

interface ImageUploadResult {
  asset?: string;
  error?: { code: string; message: string };
}

/**
 * Register, upload and return the digital-media asset URN for one image.
 *
 * This is the legacy `/v2/assets` flow the text post already uses, kept on the
 * legacy API rather than mixing in `/rest/images`. A timeout is ambiguous: the
 * asset may exist, so the caller reports `pending` and never retries blindly.
 */
async function uploadImage(
  token: string,
  memberRef: string,
  media: ResolvedMedia
): Promise<ImageUploadResult> {
  const bytes = media.bytes;
  if (!bytes || bytes.length === 0) {
    return { error: { code: 'validation_failed', message: 'The image could not be read.' } };
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    return {
      error: { code: 'platform_limitation', message: 'LinkedIn accepts images up to 8 MB.' },
    };
  }

  const contentType = (media.contentType ?? '').toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
    return {
      error: {
        code: 'platform_limitation',
        message: 'LinkedIn accepts JPEG, PNG or GIF images.',
      },
    };
  }

  let registered: Response;
  try {
    registered = await fetch(`${API}/v2/assets?action=registerUpload`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'X-Restli-Protocol-Version': '2.0.0',
      },
      body: JSON.stringify({
        registerUploadRequest: {
          recipes: ['urn:li:digitalmediaRecipe:feedshare-image'],
          owner: authorUrn(memberRef),
          serviceRelationships: [
            { relationshipType: 'OWNER', identifier: 'urn:li:userGeneratedContent' },
          ],
        },
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    return {
      error: {
        code: 'provider_unavailable',
        message: `No response from LinkedIn: ${(error as Error).message}. The post may exist — check before retrying.`,
      },
    };
  }

  if (registered.status === 401) {
    return {
      error: { code: 'auth_expired', message: 'LinkedIn rejected the token. Reconnect the account.' },
    };
  }
  if (!registered.ok) {
    const detail = (await registered.text().catch(() => '')).slice(0, 300);
    return {
      error: {
        code: registered.status === 403 ? 'platform_limitation' : 'provider_rejected',
        message: `LinkedIn refused the image upload (${registered.status}). ${detail}`.trim(),
      },
    };
  }

  const payload = (await registered.json().catch(() => null)) as
    | {
        value?: {
          uploadMechanism?: Record<string, { uploadUrl?: string }>;
          asset?: string;
        };
      }
    | null;

  const mechanism = payload?.value?.uploadMechanism
    ? Object.values(payload.value.uploadMechanism)[0]
    : undefined;
  const uploadUrl = mechanism?.uploadUrl;
  const asset = payload?.value?.asset;

  if (!uploadUrl || !asset) {
    return {
      error: { code: 'provider_unavailable', message: 'LinkedIn did not return an upload target.' },
    };
  }

  let uploaded: Response;
  try {
    uploaded = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': contentType,
      },
      body: new Uint8Array(bytes),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    return {
      error: {
        code: 'provider_unavailable',
        message: `Uploading the image failed: ${(error as Error).message}. The post may exist — check before retrying.`,
      },
    };
  }

  if (!uploaded.ok) {
    const detail = (await uploaded.text().catch(() => '')).slice(0, 300);
    return {
      error: {
        code: uploaded.status === 401 ? 'auth_expired' : 'provider_rejected',
        message: `LinkedIn refused the image (${uploaded.status}). ${detail}`.trim(),
      },
    };
  }

  return { asset };
}

export const linkedinAdapter: PlatformAdapter = {
  key: 'linkedin',

  capabilities: {
    publish: true,
    // No inbox: messaging is not in our scopes, so the UI must not offer it.
    inbox: false,
    analytics: false,
    media: { maxItems: 1, images: true, video: false, maxBytes: 8 * 1024 * 1024 },
    postTypes: ['text', 'image'],
    features: {
      typing: false,
      readReceipts: false,
      edit: false,
      delete: false,
      reactions: false,
      templates: false,
    },
    rules: {
      replyWindowHours: null,
      requiresTemplate: false,
      canStartConversation: false,
      perMessageStatus: false,
    },
  } satisfies AdapterCapabilities,

  connect: {
    async start(ctx: ConnectCtx, _req: ConnectRequest) {
      const app = appConfigFrom(ctx);
      // A fresh, single-use state per attempt; the route stores its hash.
      const state = crypto.randomBytes(32).toString('hex');
      return {
        kind: 'redirect' as const,
        url: authorizeUrl(state, app),
        state,
      };
    },

    async complete(ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const code = String((payload as { code?: string })?.code ?? '').trim();
      if (!code) throw new ValidationFailed('LinkedIn returned no authorization code.');

      const app = appConfigFrom(ctx);
      const token = await exchangeCode(code, app);
      const profile = await fetchProfile(token.access_token);

      return {
        platformAccountRef: profile.sub,
        displayName: displayName(profile),
        credential: {
          token: token.access_token,
          accountRef: profile.sub,
          expiresAt: new Date(Date.now() + token.expires_in * 1000).toISOString(),
          extra: token.scope ? { scope: token.scope } : undefined,
        },
      };
    },

    async health(_account: Account, cred: Credential): Promise<AccountHealth> {
      try {
        await fetchProfile(cred.token);
        return { tokenValid: true, canPost: true, canFetch: true, needsReconnect: false, issues: [] };
      } catch (error) {
        return {
          tokenValid: false,
          canPost: false,
          canFetch: false,
          needsReconnect: true,
          issues: [(error as Error).message],
        };
      }
    },

    async disconnect() {
      // LinkedIn has no token revocation endpoint available to us. Local delete
      // stops Relay sending; it does not revoke the grant.
    },
  },

  publish: {
    async validate(draft: PostDraft): Promise<ValidationIssue[]> {
      const issues: ValidationIssue[] = [];
      const text = draft.content?.trim() ?? '';

      if (!text) issues.push({ field: 'content', message: 'LinkedIn needs text to publish.' });
      if (text.length > TEXT_LIMIT) {
        issues.push({ field: 'content', message: `LinkedIn allows ${TEXT_LIMIT} characters.` });
      }

      return issues;
    },

    async execute(
      target: PostTarget,
      media: ResolvedMedia[],
      cred: Credential
    ): Promise<PublishResult> {
      const text = target.content?.trim() ?? '';
      const image = (media ?? []).find(
        (item) =>
          Boolean(item.bytes && item.bytes.length > 0) &&
          (item.contentType ?? '').toLowerCase().startsWith('image/')
      );

      if (!text && !image) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'Nothing to publish.' },
        };
      }

      // The author comes from the stored credential, never from the caller.
      const memberRef = cred.accountRef ?? '';
      if (!memberRef) {
        return {
          status: 'pending',
          error: { code: 'not_connected', message: 'Reconnect this LinkedIn account.' },
        };
      }

      const visibility =
        String((target.options?.visibility as string | undefined) ?? 'CONNECTIONS') === 'PUBLIC'
          ? 'PUBLIC'
          : 'CONNECTIONS';

      // An image is uploaded first; the post then references its asset URN.
      let assetUrn: string | null = null;
      if (image) {
        const result = await uploadImage(cred.token, memberRef, image);
        if (result.error) {
          return { status: 'pending', error: result.error };
        }
        assetUrn = result.asset ?? null;
      }

      const body = {
        author: authorUrn(memberRef),
        lifecycleState: 'PUBLISHED',
        specificContent: {
          'com.linkedin.ugc.ShareContent': {
            shareCommentary: { text },
            shareMediaCategory: assetUrn ? 'IMAGE' : 'NONE',
            ...(assetUrn ? { media: [{ status: 'READY', media: assetUrn }] } : {}),
          },
        },
        visibility: { 'com.linkedin.ugc.MemberNetworkVisibility': visibility },
      };

      let response: Response;
      try {
        response = await fetch(`${API}/v2/ugcPosts`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${cred.token}`,
            'content-type': 'application/json',
            'X-Restli-Protocol-Version': '2.0.0',
          },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(20_000),
        });
      } catch (error) {
        // A timeout may still have created the post; never retry blindly.
        return {
          status: 'pending',
          error: {
            code: 'provider_unavailable',
            message: `No response from LinkedIn: ${(error as Error).message}. The post may exist — check before retrying.`,
          },
        };
      }

      if (response.status === 401) {
        return {
          status: 'pending',
          error: { code: 'auth_expired', message: 'LinkedIn rejected the token. Reconnect the account.' },
        };
      }

      if (response.status !== 201) {
        const detail = (await response.text().catch(() => '')).slice(0, 300);
        return {
          status: 'pending',
          error: {
            code: response.status === 403 ? 'platform_limitation' : 'provider_rejected',
            message: `LinkedIn refused the post (${response.status}). ${detail}`.trim(),
          },
        };
      }

      const postId = response.headers.get('x-restli-id');
      if (!postId) {
        // A 201 with no id is not proof of publication.
        return {
          status: 'pending',
          error: {
            code: 'unknown_outcome',
            message: 'LinkedIn accepted the request but returned no post id; verify before retrying.',
          },
        };
      }

      return {
        status: 'published',
        platformPostRef: postId,
        platformUrl: `https://www.linkedin.com/feed/update/${postId}/`,
      };
    },
  },

  webhook: {
    // LinkedIn pushes us nothing on these scopes.
    verify(): boolean {
      return false;
    },
    parse(): never[] {
      return [];
    },
  },

  limits: { velocityPerHour: 10, dailyCap: 50 },
};

export { PlatformLimitation };
