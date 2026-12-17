import crypto from 'node:crypto';
import type {
  Account,
  AccountHealth,
  AdapterCapabilities,
  Credential,
  ConnectCtx,
  ConnectedAccount,
  PlatformAdapter,
  PublishResult,
  PostDraft,
  PostTarget,
  ResolvedMedia,
  ValidationIssue,
} from '../types';
import { ValidationFailed } from '../types';

/**
 * Facebook Pages — publishing through the versioned Meta Graph API.
 *
 * Only authorised Pages are supported (never personal timelines). OAuth
 * discovers Pages on the server; the user explicitly selects Pages in Channels,
 * and each selected Page becomes one Relay account holding its encrypted Page
 * token. Publishing uses appsecret_proof and internally constructed Graph
 * paths only.
 */

const GRAPH_HOST = 'https://graph.facebook.com';
const DEFAULT_VERSION = 'v27.0';
const DEFAULT_SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 63206;

export interface FacebookPage {
  id: string;
  name: string;
  accessToken: string;
  tasks: string[];
  pictureUrl?: string;
}

interface FacebookAppConfig {
  appId: string;
  appSecret: string;
  redirectUri: string;
  version: string;
  loginMode: 'standard' | 'business';
  loginConfigId: string;
  scopes: string[];
}

function enabledScopes(): string[] {
  const scopes = [...DEFAULT_SCOPES];
  if (process.env.FACEBOOK_COMMENTS_ENABLED === 'true') {
    scopes.push('pages_read_user_content', 'pages_manage_engagement', 'pages_manage_metadata');
  }
  if (process.env.FACEBOOK_MESSAGING_ENABLED === 'true') {
    scopes.push('pages_messaging', 'pages_manage_metadata');
  }
  return [...new Set(scopes)];
}

function appConfigFrom(app?: ConnectCtx['app']): FacebookAppConfig {
  const appId = app?.clientId ?? process.env.FACEBOOK_APP_ID ?? '';
  const appSecret = app?.clientSecret ?? process.env.FACEBOOK_APP_SECRET ?? '';
  const redirectUri = app?.redirectUri ?? process.env.FACEBOOK_REDIRECT_URI ?? '';
  const version = (process.env.FACEBOOK_GRAPH_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION;
  const loginMode = (process.env.FACEBOOK_LOGIN_MODE ?? 'standard').toLowerCase() === 'business'
    ? 'business'
    : 'standard';
  const loginConfigId = (process.env.FACEBOOK_LOGIN_CONFIG_ID ?? '').trim();
  const scopeText = app?.scopes ?? process.env.FACEBOOK_SCOPES ?? '';

  if (!appId || !appSecret || !redirectUri) {
    throw new ValidationFailed(
      'Facebook app credentials are not set. Add them in Channels → Facebook, or configure FACEBOOK_APP_ID/SECRET/REDIRECT_URI.'
    );
  }
  const scopes = scopeText
    .split(/[\s,]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
  return {
    appId,
    appSecret,
    redirectUri,
    version,
    loginMode,
    loginConfigId,
    scopes: scopes.length > 0 ? [...new Set(scopes)] : enabledScopes(),
  };
}

function appSecretProof(token: string, appSecret: string): string {
  return crypto.createHmac('sha256', appSecret).update(token).digest('hex');
}

function graphUrl(config: Pick<FacebookAppConfig, 'version'>, path: string, params?: Record<string, string>): URL {
  const cleanPath = path.replace(/^\/+/, '');
  if (!cleanPath || cleanPath.includes('..') || /^https?:/i.test(cleanPath)) {
    throw new ValidationFailed('Invalid Facebook Graph API path.');
  }
  const url = new URL(`${GRAPH_HOST}/${config.version}/${cleanPath}`);
  if (params) {
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  }
  return url;
}

class GraphApiError extends Error {
  readonly httpStatus: number;
  readonly graphCode?: number;

  constructor(message: string, httpStatus: number, graphCode?: number) {
    super(message);
    this.name = 'GraphApiError';
    this.httpStatus = httpStatus;
    this.graphCode = graphCode;
  }
}

interface GraphErrorPayload {
  error?: {
    message?: string;
    code?: number;
    type?: string;
    error_subcode?: number;
  };
}

async function parseGraph<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => null)) as (T & GraphErrorPayload) | null;
  if (!response.ok || payload?.error) {
    const code = payload?.error?.code;
    const raw = payload?.error?.message ?? `Facebook request failed (${response.status}).`;
    const message = raw.replace(/access_token=[^&\s]+/gi, 'access_token=[redacted]').slice(0, 240);
    throw new GraphApiError(message, response.status, code);
  }
  if (!payload) throw new GraphApiError('Facebook returned an empty response.', response.status);
  return payload;
}

function credentialPageId(cred: Credential): string {
  const ref = String(cred.accountRef ?? '').trim();
  if (!ref || ref.includes(':') || ref === 'unselected') {
    throw new ValidationFailed('Select a Facebook Page in Channels → Facebook before publishing.');
  }
  return ref;
}

/** Read the server-stored Page discovery result from a pending credential. */
export function readPendingFacebookPages(
  credential: Pick<Credential, 'extra'>
): FacebookPage[] {
  const raw = credential.extra?.pages;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => item as Record<string, unknown>)
      .filter((item) => item && typeof item.id === 'string' && typeof item.accessToken === 'string')
      .map((item) => ({
        id: String(item.id),
        name: String(item.name ?? `Page ${item.id}`),
        accessToken: String(item.accessToken),
        tasks: Array.isArray(item.tasks) ? item.tasks.map(String) : [],
        ...(typeof item.pictureUrl === 'string' ? { pictureUrl: item.pictureUrl } : {}),
      }));
  } catch {
    return [];
  }
}

function failureFromGraph(error: unknown, action: string): PublishResult {
  if (error instanceof GraphApiError) {
    const code = error.graphCode;
    if (code === 190 || error.httpStatus === 401) {
      return {
        status: 'pending',
        error: { code: 'auth_expired', message: 'Facebook rejected the Page token. Reconnect the Page.' },
      };
    }
    if (code === 10 || code === 200 || code === 299 || error.httpStatus === 403) {
      return {
        status: 'pending',
        error: {
          code: 'platform_limitation',
          message: `Facebook refused ${action}: ${error.message}`,
        },
      };
    }
    if (error.httpStatus === 429 || code === 4 || code === 17 || code === 32 || code === 613 || error.httpStatus >= 500) {
      return {
        status: 'pending',
        error: {
          code: 'provider_unavailable',
          message: `Facebook is temporarily unavailable while ${action}: ${error.message}`,
        },
      };
    }
    return {
      status: 'pending',
      error: { code: 'provider_rejected', message: `Facebook refused ${action}: ${error.message}` },
    };
  }
  return {
    status: 'pending',
    error: {
      code: 'provider_unavailable',
      message: `No response from Facebook while ${action}: ${(error as Error).message}. The post may exist — check before retrying.`,
    },
  };
}

function imageFileName(media: ResolvedMedia, index: number): string {
  if (media.filename) return media.filename;
  const type = (media.contentType ?? '').toLowerCase();
  return `relay-image-${index + 1}.${type === 'image/png' ? 'png' : 'jpg'}`;
}

export const facebookAdapter: PlatformAdapter = {
  key: 'facebook',

  capabilities: {
    publish: true,
    inbox: false,
    analytics: false,
    media: { maxItems: MAX_IMAGES, images: true, video: false, maxBytes: MAX_IMAGE_BYTES },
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
    async start(ctx: ConnectCtx) {
      const config = appConfigFrom(ctx.app);
      const state = crypto.randomBytes(32).toString('hex');
      const params = new URLSearchParams({
        client_id: config.appId,
        redirect_uri: config.redirectUri,
        response_type: 'code',
        state,
      });
      if (config.loginMode === 'business' && config.loginConfigId) {
        params.set('config_id', config.loginConfigId);
      } else {
        params.set('scope', config.scopes.join(','));
      }
      return {
        kind: 'redirect' as const,
        url: `https://www.facebook.com/${config.version}/dialog/oauth?${params.toString()}`,
        state,
      };
    },

    async complete(ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const code = String((payload as { code?: string })?.code ?? '').trim();
      if (!code) throw new ValidationFailed('Facebook returned no authorization code.');
      const config = appConfigFrom(ctx.app);

      let exchange: Response;
      try {
        exchange = await fetch(
          graphUrl(config, 'oauth/access_token', {
            client_id: config.appId,
            client_secret: config.appSecret,
            redirect_uri: config.redirectUri,
            code,
          }),
          { signal: AbortSignal.timeout(15_000), redirect: 'error' }
        );
      } catch (error) {
        throw new ValidationFailed(`Facebook token request failed: ${(error as Error).message}`);
      }
      const shortToken = await parseGraph<{ access_token?: string; expires_in?: number }>(exchange);
      if (!shortToken.access_token) throw new ValidationFailed('Facebook returned no access token.');

      // Exchange the short-lived user token for a long-lived one where supported.
      let userToken = shortToken.access_token;
      let expiresIn = shortToken.expires_in;
      try {
        const longRes = await fetch(
          graphUrl(config, 'oauth/access_token', {
            grant_type: 'fb_exchange_token',
            client_id: config.appId,
            client_secret: config.appSecret,
            fb_exchange_token: shortToken.access_token,
          }),
          { signal: AbortSignal.timeout(15_000), redirect: 'error' }
        );
        const longData = await parseGraph<{ access_token?: string; expires_in?: number }>(longRes);
        if (longData.access_token) {
          userToken = longData.access_token;
          expiresIn = longData.expires_in ?? expiresIn;
        }
      } catch {
        // Some login configurations return an already long-lived token; keep the original.
      }

      const proof = appSecretProof(userToken, config.appSecret);
      let meRes: Response;
      try {
        meRes = await fetch(graphUrl(config, 'me', { fields: 'id,name', appsecret_proof: proof }), {
          headers: { authorization: `Bearer ${userToken}` },
          signal: AbortSignal.timeout(15_000),
          redirect: 'error',
        });
      } catch (error) {
        throw new ValidationFailed(`Facebook profile request failed: ${(error as Error).message}`);
      }
      const me = await parseGraph<{ id?: string; name?: string }>(meRes);
      if (!me.id) throw new ValidationFailed('Facebook did not return the user id.');
      const facebookUserId = String(me.id);
      const facebookUserName = me.name?.trim() || 'Facebook user';

      const pages: FacebookPage[] = [];
      let after: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const params: Record<string, string> = {
          fields: 'id,name,access_token,tasks,picture',
          limit: '100',
          appsecret_proof: proof,
        };
        if (after) params.after = after;
        let accountsRes: Response;
        try {
          accountsRes = await fetch(graphUrl(config, 'me/accounts', params), {
            headers: { authorization: `Bearer ${userToken}` },
            signal: AbortSignal.timeout(20_000),
            redirect: 'error',
          });
        } catch (error) {
          throw new ValidationFailed(`Facebook Page discovery failed: ${(error as Error).message}`);
        }
        const data = await parseGraph<{
          data?: Array<{
            id?: string;
            name?: string;
            access_token?: string;
            tasks?: string[];
            picture?: { data?: { url?: string } };
          }>;
          paging?: { cursors?: { after?: string } };
        }>(accountsRes);
        for (const pageData of data.data ?? []) {
          if (!pageData.id || !pageData.access_token) continue;
          pages.push({
            id: String(pageData.id),
            name: pageData.name?.trim() || `Page ${pageData.id}`,
            accessToken: pageData.access_token,
            tasks: Array.isArray(pageData.tasks) ? pageData.tasks.map(String) : [],
            ...(pageData.picture?.data?.url ? { pictureUrl: pageData.picture.data.url } : {}),
          });
        }
        after = data.paging?.cursors?.after;
        if (!after) break;
      }

      const pendingRef = `facebook:${facebookUserId}:unselected`;
      const extra: Record<string, string> = {
        facebookUserId,
        facebookUserName,
        pages: JSON.stringify(pages),
        graphVersion: config.version,
      };

      return {
        platformAccountRef: pendingRef,
        displayName: facebookUserName,
        credential: {
          token: userToken,
          accountRef: pendingRef,
          ...(typeof expiresIn === 'number' && expiresIn > 0
            ? { expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() }
            : {}),
          extra,
        },
      };
    },

    async health(_account: Account, cred: Credential): Promise<AccountHealth> {
      const appSecret = process.env.FACEBOOK_APP_SECRET ?? '';
      const version = (process.env.FACEBOOK_GRAPH_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION;
      const proof = appSecret ? appSecretProof(cred.token, appSecret) : undefined;
      const pageId = String(cred.accountRef ?? '');
      const pending = !pageId || pageId.includes(':');
      try {
        const url = pending
          ? graphUrl({ version }, 'me', {
              fields: 'id,name',
              ...(proof ? { appsecret_proof: proof } : {}),
            })
          : graphUrl({ version }, `${encodeURIComponent(pageId)}`, {
              fields: 'id,name',
              ...(proof ? { appsecret_proof: proof } : {}),
            });
        const response = await fetch(url, {
          headers: { authorization: `Bearer ${cred.token}` },
          signal: AbortSignal.timeout(15_000),
          redirect: 'error',
        });
        await parseGraph<{ id?: string }>(response);
        return {
          tokenValid: true,
          canPost: !pending,
          canFetch: !pending,
          needsReconnect: false,
          issues: pending ? ['Select a Facebook Page to activate publishing.'] : [],
        };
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
      // Local disconnect removes Relay's stored token. App-wide Meta permissions
      // are not revoked because other integrations (e.g. WhatsApp) may share them.
    },
  },

  publish: {
    async validate(draft: PostDraft, target: PostTarget): Promise<ValidationIssue[]> {
      const issues: ValidationIssue[] = [];
      const text = draft.content ?? '';
      const link = String(target.options?.link ?? '').trim();
      if ([...text].length > MAX_MESSAGE_LENGTH) {
        issues.push({
          field: 'content',
          message: `Facebook posts are limited to ${MAX_MESSAGE_LENGTH} characters.`,
        });
      }
      if (link) {
        try {
          const url = new URL(link);
          if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('scheme');
        } catch {
          issues.push({ field: 'link', message: 'Enter a valid http or https link.' });
        }
      }
      return issues;
    },

    async execute(
      target: PostTarget,
      media: ResolvedMedia[],
      cred: Credential
    ): Promise<PublishResult> {
      let pageId: string;
      try {
        pageId = credentialPageId(cred);
      } catch (error) {
        return {
          status: 'pending',
          error: { code: 'not_connected', message: (error as Error).message },
        };
      }

      const pageToken = cred.token;
      const version = (process.env.FACEBOOK_GRAPH_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION;
      const appSecret =
        String(target.options?.facebookAppSecret ?? '').trim() || process.env.FACEBOOK_APP_SECRET || '';
      const proof = appSecret ? appSecretProof(pageToken, appSecret) : '';

      const text = (target.content ?? '').trim();
      const link = String(target.options?.link ?? '').trim();
      const imageMedia = (media ?? []).filter(
        (item) =>
          Boolean(item.bytes && item.bytes.length > 0) &&
          (item.contentType ?? '').toLowerCase().startsWith('image/')
      );
      const videoMedia = (media ?? []).filter(
        (item) =>
          Boolean(item.bytes && item.bytes.length > 0) &&
          (item.contentType ?? '').toLowerCase().startsWith('video/')
      );

      if (videoMedia.length > 0) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message: 'Facebook video publishing is not enabled yet.',
          },
        };
      }
      if (!text && imageMedia.length === 0) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'Facebook needs text or images to publish.' },
        };
      }
      if ([...text].length > MAX_MESSAGE_LENGTH) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message: `Facebook posts are limited to ${MAX_MESSAGE_LENGTH} characters.`,
          },
        };
      }
      if (link) {
        try {
          const parsed = new URL(link);
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('scheme');
        } catch {
          return {
            status: 'pending',
            error: { code: 'validation_failed', message: 'Enter a valid http or https link.' },
          };
        }
      }
      if (imageMedia.length > 0 && link) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: 'Facebook link posts cannot include image attachments.',
          },
        };
      }
      if (imageMedia.length > MAX_IMAGES) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message: `Facebook supports up to ${MAX_IMAGES} images per post in Relay.`,
          },
        };
      }
      for (const image of imageMedia) {
        const type = (image.contentType ?? '').toLowerCase();
        if (type !== 'image/jpeg' && type !== 'image/png') {
          return {
            status: 'pending',
            error: { code: 'platform_limitation', message: 'Facebook accepts JPEG or PNG images.' },
          };
        }
        if (!image.bytes || image.bytes.length > MAX_IMAGE_BYTES) {
          return {
            status: 'pending',
            error: { code: 'platform_limitation', message: 'Facebook images must be 10 MB or smaller.' },
          };
        }
      }

      const feedPath = `${encodeURIComponent(pageId)}/feed`;
      try {
        if (imageMedia.length === 0) {
          const form = new URLSearchParams();
          if (text) form.set('message', text);
          if (link) form.set('link', link);
          if (proof) form.set('appsecret_proof', proof);
          const response = await fetch(graphUrl({ version }, feedPath).toString(), {
            method: 'POST',
            headers: {
              authorization: `Bearer ${pageToken}`,
              'content-type': 'application/x-www-form-urlencoded',
            },
            body: form.toString(),
            signal: AbortSignal.timeout(20_000),
            redirect: 'error',
          });
          const data = await parseGraph<{ id?: string }>(response);
          if (!data.id) {
            return {
              status: 'pending',
              error: {
                code: 'unknown_outcome',
                message: 'Facebook accepted the request but returned no post id; verify before retrying.',
              },
            };
          }
          return {
            status: 'published',
            platformPostRef: data.id,
            platformUrl: `https://www.facebook.com/${data.id}`,
          };
        }

        if (imageMedia.length === 1) {
          const image = imageMedia[0]!;
          const form = new FormData();
          form.append(
            'source',
            new Blob([new Uint8Array(image.bytes!)], { type: (image.contentType ?? '').toLowerCase() }),
            imageFileName(image, 0)
          );
          if (text) form.append('caption', text);
          form.append('published', 'true');
          if (proof) form.append('appsecret_proof', proof);
          const response = await fetch(
            graphUrl({ version }, `${encodeURIComponent(pageId)}/photos`).toString(),
            {
              method: 'POST',
              headers: { authorization: `Bearer ${pageToken}` },
              body: form,
              signal: AbortSignal.timeout(60_000),
              redirect: 'error',
            }
          );
          const data = await parseGraph<{ id?: string; post_id?: string }>(response);
          const ref = data.post_id || data.id;
          if (!ref) {
            return {
              status: 'pending',
              error: {
                code: 'unknown_outcome',
                message: 'Facebook accepted the photo but returned no id; verify before retrying.',
              },
            };
          }
          return {
            status: 'published',
            platformPostRef: ref,
            platformUrl: `https://www.facebook.com/${ref}`,
          };
        }

        // Multiple images: upload all unpublished photos first; publish nothing
        // if any upload fails.
        const photoIds: string[] = [];
        for (let index = 0; index < imageMedia.length; index += 1) {
          const image = imageMedia[index]!;
          const form = new FormData();
          form.append(
            'source',
            new Blob([new Uint8Array(image.bytes!)], { type: (image.contentType ?? '').toLowerCase() }),
            imageFileName(image, index)
          );
          form.append('published', 'false');
          if (proof) form.append('appsecret_proof', proof);
          const upload = await fetch(
            graphUrl({ version }, `${encodeURIComponent(pageId)}/photos`).toString(),
            {
              method: 'POST',
              headers: { authorization: `Bearer ${pageToken}` },
              body: form,
              signal: AbortSignal.timeout(60_000),
              redirect: 'error',
            }
          );
          const uploaded = await parseGraph<{ id?: string }>(upload);
          if (!uploaded.id) {
            return {
              status: 'pending',
              error: {
                code: 'provider_unavailable',
                message: 'Facebook did not return a photo id; the multi-image post was not published.',
              },
            };
          }
          photoIds.push(uploaded.id);
        }

        const feedForm = new URLSearchParams();
        if (text) feedForm.set('message', text);
        photoIds.forEach((photoId, index) => {
          feedForm.set(`attached_media[${index}]`, JSON.stringify({ media_fbid: photoId }));
        });
        if (proof) feedForm.set('appsecret_proof', proof);
        const response = await fetch(graphUrl({ version }, feedPath).toString(), {
          method: 'POST',
          headers: {
            authorization: `Bearer ${pageToken}`,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: feedForm.toString(),
          signal: AbortSignal.timeout(20_000),
          redirect: 'error',
        });
        const data = await parseGraph<{ id?: string }>(response);
        if (!data.id) {
          return {
            status: 'pending',
            error: {
              code: 'unknown_outcome',
              message: 'Facebook accepted the multi-image post but returned no id; verify before retrying.',
            },
          };
        }
        return {
          status: 'published',
          platformPostRef: data.id,
          platformUrl: `https://www.facebook.com/${data.id}`,
        };
      } catch (error) {
        return failureFromGraph(error, 'publishing the post');
      }
    },
  },

  webhook: {
    verify(): boolean {
      return false;
    },
    parse(): never[] {
      return [];
    },
  },

  limits: { velocityPerHour: 10, dailyCap: 50 },
};
