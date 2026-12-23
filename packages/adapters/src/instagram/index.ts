import crypto from 'node:crypto';
import { verifyWhatsAppSignature } from '@relay/core';
import type {
  Account,
  AccountHealth,
  AdapterCapabilities,
  Attachment,
  ConnectCtx,
  ConnectedAccount,
  Credential,
  NormalizedEvent,
  PlatformAdapter,
  PostDraft,
  PostTarget,
  PublishResult,
  ResolvedMedia,
  ValidationIssue,
} from '../types';
import {
  AuthExpired,
  PlatformLimitation,
  ProviderUnavailable,
  ValidationFailed,
} from '../types';

/**
 * Instagram professional accounts through the Instagram API with Instagram
 * Login (instagram_business_* scopes, graph.instagram.com).
 *
 * Only professional (Business/Creator) accounts are supported. Publishing uses
 * public, short-lived signed image URLs; Relay never exposes its media route
 * without an HMAC signature.
 */

const GRAPH_HOST = 'https://graph.instagram.com';
const FACEBOOK_GRAPH_HOST = 'https://graph.facebook.com';
const OAUTH_AUTHORIZE_URL = 'https://www.instagram.com/oauth/authorize';
const OAUTH_TOKEN_URL = 'https://api.instagram.com/oauth/access_token';
const FACEBOOK_OAUTH_DIALOG_URL = 'https://www.facebook.com';
const DEFAULT_VERSION = 'v27.0';
const DEFAULT_SCOPES = [
  'instagram_business_basic',
  'instagram_business_content_publish',
  'instagram_business_manage_comments',
  'instagram_business_manage_messages',
];
/** Permissions requested by the Facebook Login for Business configuration (not URL scopes). */
export const INSTAGRAM_UNIFIED_PERMISSIONS = [
  'instagram_basic',
  'instagram_content_publish',
  'instagram_manage_comments',
  'instagram_manage_messages',
];
const MAX_CAPTION_LENGTH = 2200;
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 1000;
const CONTAINER_POLL_MS = 2000;
const CONTAINER_TIMEOUT_MS = 60_000;
const REELS_CONTAINER_TIMEOUT_MS = 180_000;

type InstagramLoginFlow = 'instagram' | 'unified';

interface InstagramConfig {
  appId: string;
  appSecret: string;
  redirectUri: string;
  version: string;
  scopes: string[];
  configId: string;
  loginFlow: InstagramLoginFlow;
}

export interface InstagramAuthorizedAccount {
  id: string;
  username: string;
  name?: string;
}

function enabledScopes(): string[] {
  const scopes = ['instagram_business_basic', 'instagram_business_content_publish'];
  if (process.env.INSTAGRAM_COMMENTS_ENABLED !== 'false') {
    scopes.push('instagram_business_manage_comments');
  }
  if (process.env.INSTAGRAM_MESSAGING_ENABLED !== 'false') {
    scopes.push('instagram_business_manage_messages');
  }
  return [...new Set(scopes)];
}

function appConfigFrom(app?: ConnectCtx['app']): InstagramConfig {
  const appId = app?.clientId ?? process.env.INSTAGRAM_APP_ID ?? '';
  const appSecret = app?.clientSecret ?? process.env.INSTAGRAM_APP_SECRET ?? '';
  const redirectUri = app?.redirectUri ?? process.env.INSTAGRAM_REDIRECT_URI ?? '';
  const version =
    (process.env.INSTAGRAM_GRAPH_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION;
  const scopeText = app?.scopes ?? process.env.INSTAGRAM_SCOPES ?? '';
  const configId = (app?.configId ?? process.env.INSTAGRAM_LOGIN_CONFIG_ID ?? '').trim();
  const rawMode = (app?.loginMode ?? process.env.INSTAGRAM_LOGIN_MODE ?? '').trim().toLowerCase();
  if (!appId || !appSecret || !redirectUri) {
    throw new ValidationFailed(
      'Instagram app credentials are not set. Add them in Channels → Instagram, or configure INSTAGRAM_APP_ID/SECRET/REDIRECT_URI.'
    );
  }
  const loginFlow: InstagramLoginFlow =
    rawMode === 'unified'
      ? 'unified'
      : rawMode === 'instagram'
        ? 'instagram'
        : configId
          ? 'unified'
          : 'instagram';
  if (loginFlow === 'unified' && !configId) {
    throw new ValidationFailed(
      'Unified Login needs a Facebook Login for Business Configuration ID. Add it in Channels → Instagram.'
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
    scopes: scopes.length > 0 ? [...new Set(scopes)] : enabledScopes(),
    configId,
    loginFlow,
  };
}

function loginFlowFor(cred: Credential): InstagramLoginFlow {
  return String(cred.extra?.instagramLoginFlow ?? '').toLowerCase() === 'unified'
    ? 'unified'
    : 'instagram';
}

function graphHostFor(cred: Credential): string {
  return loginFlowFor(cred) === 'unified' ? FACEBOOK_GRAPH_HOST : GRAPH_HOST;
}

function versionFor(cred?: Pick<Credential, 'extra'>): string {
  const fromExtra = cred?.extra?.graphVersion?.trim();
  if (fromExtra) return fromExtra;
  return (process.env.INSTAGRAM_GRAPH_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION;
}

/** Fields Relay subscribes on each Instagram professional account. */
export function instagramWebhookFields(): string[] {
  const fields: string[] = [];
  if (process.env.INSTAGRAM_COMMENTS_ENABLED !== 'false') fields.push('comments');
  if (process.env.INSTAGRAM_MESSAGING_ENABLED !== 'false') fields.push('messages');
  return fields;
}

/** Read discovered Instagram accounts from a pending Unified Login credential. */
export function readPendingInstagramAccounts(
  credential: Pick<Credential, 'extra'>
): InstagramAuthorizedAccount[] {
  const raw = credential.extra?.assignedAccounts;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => item as Record<string, unknown>)
      .filter(
        (item) =>
          item &&
          typeof item.id === 'string' &&
          item.id.length > 0 &&
          !item.id.includes(':')
      )
      .map((item) => ({
        id: String(item.id),
        username: typeof item.username === 'string' ? item.username : '',
        ...(typeof item.name === 'string' && item.name ? { name: item.name } : {}),
      }));
  } catch {
    return [];
  }
}

function graphUrl(
  cfg: Pick<InstagramConfig, 'version'>,
  path: string,
  params?: Record<string, string>,
  host = GRAPH_HOST
): URL {
  const clean = path.replace(/^\/+/, '');
  if (!clean || clean.includes('..') || /^https?:/i.test(clean)) {
    throw new ValidationFailed('Invalid Instagram API path.');
  }
  const url = new URL(`${host}/${cfg.version}/${clean}`);
  if (params) {
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  }
  return url;
}

class InstagramApiError extends Error {
  readonly httpStatus: number;
  readonly graphCode?: number;
  readonly graphSubcode?: number;

  constructor(message: string, httpStatus: number, graphCode?: number, graphSubcode?: number) {
    super(message);
    this.name = 'InstagramApiError';
    this.httpStatus = httpStatus;
    this.graphCode = graphCode;
    this.graphSubcode = graphSubcode;
  }
}

class ContainerFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContainerFailure';
  }
}

interface InstagramErrorPayload {
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
  };
  error_message?: string;
  error_type?: string;
  code?: number;
  error_subcode?: number;
}

async function parseInstagramJson<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => null)) as
    | (T & InstagramErrorPayload)
    | null;
  if (!response.ok || payload?.error || payload?.error_message) {
    const code = payload?.error?.code ?? payload?.code;
    const subcode = payload?.error?.error_subcode ?? payload?.error_subcode;
    const raw =
      payload?.error?.message ??
      payload?.error_message ??
      `Instagram request failed (${response.status}).`;
    const message = raw
      .replace(/access_token=[^&\s]+/gi, 'access_token=[redacted]')
      .slice(0, 260);
    throw new InstagramApiError(message, response.status, code, subcode);
  }
  if (!payload) throw new InstagramApiError('Instagram returned an empty response.', response.status);
  return payload;
}

async function graphFetch<T>(input: {
  host?: string;
  version: string;
  path: string;
  token: string;
  method?: 'GET' | 'POST';
  query?: Record<string, string>;
  form?: Record<string, string>;
  json?: unknown;
}): Promise<T> {
  const url = graphUrl(
    { version: input.version },
    input.path,
    {
      access_token: input.token,
      ...(input.query ?? {}),
    },
    input.host ?? GRAPH_HOST
  );
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: string | undefined;
  if (input.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(input.json);
  } else if (input.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(input.form).toString();
  }
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method: input.method ?? 'GET',
      headers,
      body,
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
  } catch (error) {
    throw new ProviderUnavailable(`No response from Instagram: ${(error as Error).message}`);
  }
  return parseInstagramJson<T>(response);
}

async function refreshLongLivedToken(
  token: string
): Promise<{ accessToken: string; expiresIn?: number }> {
  const url = new URL(`${GRAPH_HOST}/refresh_access_token`);
  url.searchParams.set('grant_type', 'ig_refresh_token');
  url.searchParams.set('access_token', token);
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
      redirect: 'error',
    });
  } catch (error) {
    throw new ProviderUnavailable(`Instagram token refresh failed: ${(error as Error).message}`);
  }
  const data = await parseInstagramJson<{ access_token?: string; expires_in?: number }>(response);
  if (!data.access_token) throw new ValidationFailed('Instagram returned no refreshed token.');
  return { accessToken: data.access_token, expiresIn: data.expires_in };
}

function failureFromInstagram(error: unknown, action: string): PublishResult {
  if (error instanceof ContainerFailure) {
    return {
      status: 'pending',
      error: { code: 'provider_rejected', message: error.message },
    };
  }
  if (error instanceof InstagramApiError) {
    const code = error.graphCode;
    if (code === 190 || error.httpStatus === 401) {
      return {
        status: 'pending',
        error: {
          code: 'auth_expired',
          message: 'Instagram rejected the access token. Reconnect the Instagram account.',
        },
      };
    }
    if (code === 10 || code === 200 || code === 299 || error.httpStatus === 403) {
      return {
        status: 'pending',
        error: {
          code: 'platform_limitation',
          message: `Instagram refused ${action}: ${error.message}`,
        },
      };
    }
    if (
      error.httpStatus === 429 ||
      code === 4 ||
      code === 17 ||
      code === 32 ||
      code === 613 ||
      error.httpStatus >= 500
    ) {
      return {
        status: 'pending',
        error: {
          code: 'provider_unavailable',
          message: `Instagram is temporarily unavailable while ${action}: ${error.message}`,
        },
      };
    }
    return {
      status: 'pending',
      error: { code: 'provider_rejected', message: `Instagram refused ${action}: ${error.message}` },
    };
  }
  return {
    status: 'pending',
    error: {
      code: 'provider_unavailable',
      message: `No response from Instagram while ${action}: ${(error as Error).message}. The post may exist — check before retrying.`,
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForContainer(input: {
  host?: string;
  version: string;
  token: string;
  containerId: string;
  timeoutMs?: number;
}): Promise<void> {
  const timeout = input.timeoutMs ?? CONTAINER_TIMEOUT_MS;
  const started = Date.now();
  for (;;) {
    const data = await graphFetch<{ status_code?: string; status?: string }>({
      host: input.host,
      version: input.version,
      path: encodeURIComponent(input.containerId),
      token: input.token,
      query: { fields: 'status_code,status' },
    });
    const code = String(data.status_code ?? '').toUpperCase();
    if (code === 'FINISHED' || code === 'PUBLISHED') return;
    if (code === 'ERROR' || code === 'EXPIRED') {
      throw new ContainerFailure(
        `Instagram could not process the media container${data.status ? `: ${data.status}` : '.'}`
      );
    }
    if (Date.now() - started >= timeout) {
      throw new ProviderUnavailable('Instagram is still processing the media container.');
    }
    await sleep(CONTAINER_POLL_MS);
  }
}

function accountRefFrom(cred: Credential): string {
  const ref = String(cred.accountRef ?? cred.extra?.instagramUserId ?? '').trim();
  if (!ref || ref.endsWith(':unselected') || ref.includes(':')) {
    throw new ValidationFailed(
      'Select an active Instagram account before publishing or sending messages.'
    );
  }
  return ref;
}

async function exchangeUnifiedCode(
  cfg: InstagramConfig,
  code: string
): Promise<{ accessToken: string; expiresIn?: number }> {
  const url = new URL(`${FACEBOOK_GRAPH_HOST}/${cfg.version}/oauth/access_token`);
  url.searchParams.set('client_id', cfg.appId);
  url.searchParams.set('client_secret', cfg.appSecret);
  url.searchParams.set('code', code);
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
      redirect: 'error',
    });
  } catch (error) {
    throw new ValidationFailed(
      `Unified Login token exchange failed: ${(error as Error).message}`
    );
  }
  let data: { access_token?: string; expires_in?: number };
  try {
    data = await parseInstagramJson<{ access_token?: string; expires_in?: number }>(response);
  } catch (error) {
    throw new ValidationFailed(`Unified Login token exchange failed: ${(error as Error).message}`);
  }
  if (!data.access_token) {
    throw new ValidationFailed('Unified Login returned no access token.');
  }
  return { accessToken: data.access_token, expiresIn: data.expires_in };
}

async function discoverUnifiedAssets(
  cfg: InstagramConfig,
  token: string
): Promise<{
  clientBusinessId: string;
  appScopedUserId: string;
  accounts: InstagramAuthorizedAccount[];
}> {
  let me: { id?: string; client_business_id?: string };
  try {
    me = await graphFetch<{ id?: string; client_business_id?: string }>({
      host: FACEBOOK_GRAPH_HOST,
      version: cfg.version,
      path: 'me',
      token,
      query: { fields: 'client_business_id' },
    });
  } catch (error) {
    throw new ValidationFailed(
      `Could not read the Unified Login business identity: ${(error as Error).message}`
    );
  }
  const clientBusinessId = String(me.client_business_id ?? '').trim();
  if (!clientBusinessId) {
    throw new ValidationFailed(
      'Meta did not return a client business ID for this Unified Login token. Make sure the login used a business portfolio.'
    );
  }

  const accounts = new Map<string, InstagramAuthorizedAccount>();
  let after: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const query: Record<string, string> = { fields: 'id,username', limit: '100' };
    if (after) query.after = after;
    let data: {
      data?: Array<{ id?: unknown; username?: unknown; name?: unknown }>;
      paging?: { cursors?: { after?: string } };
    };
    try {
      data = await graphFetch({
        host: FACEBOOK_GRAPH_HOST,
        version: cfg.version,
        path: 'me/assigned_instagram_accounts',
        token,
        query,
      });
    } catch (error) {
      throw new ValidationFailed(
        `Could not discover authorized Instagram accounts: ${(error as Error).message}`
      );
    }
    for (const row of data.data ?? []) {
      const id = row.id !== undefined && row.id !== null ? String(row.id) : '';
      if (!id || accounts.has(id)) continue;
      accounts.set(id, {
        id,
        username: typeof row.username === 'string' ? row.username : '',
        ...(typeof row.name === 'string' && row.name ? { name: row.name } : {}),
      });
    }
    const nextAfter = data.paging?.cursors?.after;
    if (!nextAfter || nextAfter === after) break;
    after = nextAfter;
  }

  const list = [...accounts.values()];
  if (list.length === 0) {
    throw new ValidationFailed(
      'No Instagram professional accounts were shared in this business login. Share at least one Instagram account and try again.'
    );
  }
  return {
    clientBusinessId,
    appScopedUserId: me.id !== undefined && me.id !== null ? String(me.id) : '',
    accounts: list,
  };
}

async function subscribeInstagramAccountFor(
  igUserId: string,
  cred: Credential
): Promise<{ subscribed: boolean }> {
  const fields = instagramWebhookFields();
  if (fields.length === 0) return { subscribed: false };
  const host = graphHostFor(cred);
  const version = versionFor(cred);
  try {
    const data = await graphFetch<{ success?: boolean }>({
      host,
      version,
      path: `${encodeURIComponent(igUserId)}/subscribed_apps`,
      token: cred.token,
      method: 'POST',
      form: { subscribed_fields: fields.join(',') },
    });
    if (data.success === false) {
      throw new PlatformLimitation('Meta refused the Instagram webhook subscription.');
    }
    return { subscribed: true };
  } catch (error) {
    if (error instanceof InstagramApiError) {
      if (error.graphCode === 190 || error.httpStatus === 401) {
        throw new AuthExpired(
          'Instagram rejected the access token while subscribing webhooks. Reconnect the account.'
        );
      }
      if (error.httpStatus === 403 || error.graphCode === 10 || error.graphCode === 200) {
        throw new PlatformLimitation(
          `Instagram webhook subscription was refused: ${error.message}`
        );
      }
    }
    throw error;
  }
}

function normalizeJpegType(contentType?: string): boolean {
  const type = (contentType ?? '').toLowerCase();
  return type === 'image/jpeg' || type === 'image/jpg';
}

function imageUrlOf(media: ResolvedMedia): string | null {
  const url = (media.url ?? '').trim();
  if (!/^https:\/\//i.test(url)) return null;
  return url;
}

async function finishPublishedMedia(input: {
  host: string;
  version: string;
  igUserId: string;
  containerId: string;
  token: string;
}): Promise<PublishResult> {
  const published = await graphFetch<{ id?: string }>({
    host: input.host,
    version: input.version,
    path: `${encodeURIComponent(input.igUserId)}/media_publish`,
    token: input.token,
    method: 'POST',
    form: { creation_id: input.containerId },
  });
  if (!published.id) {
    return {
      status: 'pending',
      error: {
        code: 'unknown_outcome',
        message:
          'Instagram accepted media_publish but returned no media id. Check the profile before retrying.',
      },
    };
  }
  let platformUrl: string | undefined;
  try {
    const permalink = await graphFetch<{ permalink?: string }>({
      host: input.host,
      version: input.version,
      path: encodeURIComponent(published.id),
      token: input.token,
      query: { fields: 'permalink' },
    });
    if (permalink.permalink) platformUrl = permalink.permalink;
  } catch {
    // Best-effort permalink; the post is already published.
  }
  return {
    status: 'published',
    platformPostRef: String(published.id),
    ...(platformUrl ? { platformUrl } : {}),
  };
}

export const instagramAdapter: PlatformAdapter = {
  key: 'instagram',

  capabilities: {
    publish: true,
    inbox: true,
    analytics: false,
    media: { maxItems: MAX_IMAGES, images: true, video: true, maxBytes: MAX_IMAGE_BYTES },
    postTypes: ['image', 'carousel', 'video'],
    features: {
      typing: false,
      readReceipts: false,
      edit: false,
      delete: false,
      reactions: false,
      templates: false,
    },
    rules: {
      replyWindowHours: 24,
      requiresTemplate: false,
      canStartConversation: false,
      perMessageStatus: false,
    },
  } satisfies AdapterCapabilities,

  connect: {
    async start(ctx: ConnectCtx) {
      const cfg = appConfigFrom(ctx.app);
      const state = crypto.randomBytes(32).toString('hex');
      if (cfg.loginFlow === 'unified') {
        // Unified Login uses Facebook Login for Business: config_id carries the
        // permissions/assets. Never pass standalone instagram_business_* scopes here.
        const params = new URLSearchParams({
          client_id: cfg.appId,
          config_id: cfg.configId,
          redirect_uri: cfg.redirectUri,
          response_type: 'code',
          state,
        });
        return {
          kind: 'redirect' as const,
          url: `${FACEBOOK_OAUTH_DIALOG_URL}/${cfg.version}/dialog/oauth?${params.toString()}`,
          state,
        };
      }
      const params = new URLSearchParams({
        client_id: cfg.appId,
        redirect_uri: cfg.redirectUri,
        response_type: 'code',
        scope: cfg.scopes.join(','),
        state,
        enable_fb_login: '0',
      });
      return {
        kind: 'redirect' as const,
        url: `${OAUTH_AUTHORIZE_URL}?${params.toString()}`,
        state,
      };
    },

    async complete(ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const code = String((payload as { code?: string })?.code ?? '').trim();
      if (!code) throw new ValidationFailed('Instagram returned no authorization code.');
      const cfg = appConfigFrom(ctx.app);

      if (cfg.loginFlow === 'unified') {
        const { accessToken, expiresIn } = await exchangeUnifiedCode(cfg, code);
        const { clientBusinessId, appScopedUserId, accounts } = await discoverUnifiedAssets(
          cfg,
          accessToken
        );
        const pendingRef = `unified:${clientBusinessId}:unselected`;
        const first = accounts[0];
        const displayName =
          accounts.length === 1 && first?.username
            ? `@${first.username}`
            : `Instagram business (${accounts.length} account${accounts.length === 1 ? '' : 's'})`;
        const extra: Record<string, string> = {
          instagramLoginFlow: 'unified',
          clientBusinessId,
          ...(appScopedUserId ? { appScopedUserId } : {}),
          configId: cfg.configId,
          metaAppId: cfg.appId,
          graphVersion: cfg.version,
          assignedAccounts: JSON.stringify(accounts),
        };
        return {
          platformAccountRef: pendingRef,
          displayName,
          credential: {
            token: accessToken,
            accountRef: pendingRef,
            ...(typeof expiresIn === 'number' && expiresIn > 0
              ? { expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() }
              : {}),
            extra,
          },
        };
      }

      let exchange: Response;
      try {
        exchange = await fetch(OAUTH_TOKEN_URL, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            client_id: cfg.appId,
            client_secret: cfg.appSecret,
            grant_type: 'authorization_code',
            redirect_uri: cfg.redirectUri,
            code,
          }).toString(),
          signal: AbortSignal.timeout(20_000),
          redirect: 'error',
        });
      } catch (error) {
        throw new ValidationFailed(`Instagram token request failed: ${(error as Error).message}`);
      }

      const tokenPayload = await parseInstagramJson<{
        access_token?: string;
        user_id?: string | number;
        id?: string | number;
        data?: Array<{
          access_token?: string;
          user_id?: string | number;
          id?: string | number;
        }>;
      }>(exchange);
      const shortData = Array.isArray(tokenPayload.data)
        ? tokenPayload.data[0] ?? {}
        : tokenPayload;
      const shortToken = shortData.access_token;
      if (!shortToken) throw new ValidationFailed('Instagram returned no access token.');
      const exchangeUserId =
        shortData.user_id !== undefined && shortData.user_id !== null
          ? String(shortData.user_id)
          : shortData.id !== undefined && shortData.id !== null
            ? String(shortData.id)
            : '';

      let longToken = shortToken;
      let expiresIn: number | undefined;
      try {
        const longUrl = new URL(`${GRAPH_HOST}/access_token`);
        longUrl.searchParams.set('grant_type', 'ig_exchange_token');
        longUrl.searchParams.set('client_secret', cfg.appSecret);
        longUrl.searchParams.set('access_token', shortToken);
        const longRes = await fetch(longUrl.toString(), {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(20_000),
          redirect: 'error',
        });
        const longData = await parseInstagramJson<{
          access_token?: string;
          expires_in?: number;
        }>(longRes);
        if (longData.access_token) {
          longToken = longData.access_token;
          expiresIn = longData.expires_in;
        }
      } catch (error) {
        throw new ValidationFailed(
          `Instagram long-lived token exchange failed: ${(error as Error).message}`
        );
      }

      let profile: {
        id?: string;
        user_id?: string;
        username?: string;
        name?: string;
        account_type?: string;
        profile_picture_url?: string;
      };
      try {
        profile = await graphFetch({
          version: cfg.version,
          path: 'me',
          token: longToken,
          query: {
            fields: 'id,user_id,username,name,account_type,profile_picture_url',
          },
        });
      } catch (error) {
        if (
          error instanceof InstagramApiError &&
          (error.httpStatus === 400 || error.httpStatus === 404)
        ) {
          profile = await graphFetch({
            version: cfg.version,
            path: 'me',
            token: longToken,
            query: { fields: 'id,user_id,username,account_type' },
          });
        } else {
          throw new ValidationFailed(`Instagram profile request failed: ${(error as Error).message}`);
        }
      }

      const instagramUserId = String(profile.id ?? profile.user_id ?? exchangeUserId).trim();
      if (!instagramUserId) throw new ValidationFailed('Instagram did not return an account id.');
      const username = profile.username?.trim() || '';
      const displayName =
        profile.name?.trim() || (username ? `@${username}` : 'Instagram account');
      const extra: Record<string, string> = {
        instagramLoginFlow: 'instagram',
        instagramUserId,
        metaAppId: cfg.appId,
        graphVersion: cfg.version,
        ...(username ? { instagramUsername: username } : {}),
        ...(profile.account_type ? { instagramAccountType: profile.account_type } : {}),
        ...(profile.profile_picture_url
          ? { profilePictureUrl: profile.profile_picture_url }
          : {}),
      };
      const resolvedExpiresIn =
        typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : 60 * 24 * 60 * 60;

      return {
        platformAccountRef: instagramUserId,
        displayName,
        credential: {
          token: longToken,
          refreshToken: longToken,
          accountRef: instagramUserId,
          expiresAt: new Date(Date.now() + resolvedExpiresIn * 1000).toISOString(),
          extra,
        },
      };
    },

    async refresh(_account: Account, cred: Credential): Promise<Credential> {
      if (loginFlowFor(cred) === 'unified') {
        throw new ValidationFailed(
          'Unified Login uses a Business Integration System User access token. Reconnect the Instagram account if Meta invalidates it.'
        );
      }
      const refreshed = await refreshLongLivedToken(cred.token);
      return {
        ...cred,
        token: refreshed.accessToken,
        refreshToken: refreshed.accessToken,
        expiresAt:
          typeof refreshed.expiresIn === 'number' && refreshed.expiresIn > 0
            ? new Date(Date.now() + refreshed.expiresIn * 1000).toISOString()
            : cred.expiresAt,
      };
    },

    async health(account: Account, cred: Credential): Promise<AccountHealth> {
      const flow = loginFlowFor(cred);
      const host = graphHostFor(cred);
      const version = versionFor(cred);
      const ref = String(account.platformAccountRef ?? cred.accountRef ?? '').trim();
      const pending = !ref || ref.endsWith(':unselected') || ref.includes(':');
      try {
        if (pending) {
          await graphFetch({
            host,
            version,
            path: 'me',
            token: cred.token,
            query: { fields: flow === 'unified' ? 'client_business_id' : 'id,username' },
          });
          return {
            tokenValid: true,
            canPost: false,
            canFetch: false,
            needsReconnect: false,
            issues: ['Choose Instagram account(s) to activate publishing.'],
          };
        }
        await graphFetch({
          host,
          version,
          path: encodeURIComponent(ref),
          token: cred.token,
          query: { fields: 'id,username' },
        });
        return {
          tokenValid: true,
          canPost: true,
          canFetch: true,
          needsReconnect: false,
          issues: [],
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
      // Local disconnect removes Relay's stored token only.
    },

    async subscribe(account: Account, cred: Credential): Promise<{ subscribed: boolean }> {
      const ref = String(account.platformAccountRef ?? cred.accountRef ?? '').trim();
      if (!ref || ref.endsWith(':unselected') || ref.includes(':')) {
        throw new ValidationFailed(
          'Select an active Instagram account before subscribing webhooks.'
        );
      }
      return subscribeInstagramAccountFor(ref, cred);
    },
  },

  publish: {
    async validate(draft: PostDraft, target: PostTarget): Promise<ValidationIssue[]> {
      void target;
      const issues: ValidationIssue[] = [];
      if ([...(draft.content ?? '')].length > MAX_CAPTION_LENGTH) {
        issues.push({
          field: 'content',
          message: `Instagram captions are limited to ${MAX_CAPTION_LENGTH} characters.`,
        });
      }
      return issues;
    },

    async execute(
      target: PostTarget,
      media: ResolvedMedia[],
      cred: Credential
    ): Promise<PublishResult> {
      let igUserId: string;
      try {
        igUserId = accountRefFrom(cred);
      } catch (error) {
        return {
          status: 'pending',
          error: { code: 'not_connected', message: (error as Error).message },
        };
      }
      const host = graphHostFor(cred);
      const version = versionFor(cred);
      const text = (target.content ?? '').trim();
      if ([...text].length > MAX_CAPTION_LENGTH) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message: `Instagram captions are limited to ${MAX_CAPTION_LENGTH} characters.`,
          },
        };
      }

      const rawMedia = media ?? [];
      const images = rawMedia.filter((item) =>
        (item.contentType ?? '').toLowerCase().startsWith('image/')
      );
      const videos = rawMedia.filter((item) =>
        (item.contentType ?? '').toLowerCase().startsWith('video/')
      );
      const other = rawMedia.filter((item) => {
        const type = (item.contentType ?? '').toLowerCase();
        return !type.startsWith('image/') && !type.startsWith('video/');
      });
      if (other.length > 0) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: 'Instagram accepts JPEG images or one MP4/MOV video (Reel) only.',
          },
        };
      }
      if (images.length > 0 && videos.length > 0) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: 'Instagram accepts either images/carousel or one Reel video, not both.',
          },
        };
      }

      if (videos.length > 0) {
        if (videos.length > 1) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'Instagram supports one video per Reel post in Relay.',
            },
          };
        }
        const video = videos[0]!;
        const videoType = (video.contentType ?? '').toLowerCase();
        if (videoType !== 'video/mp4' && videoType !== 'video/quicktime') {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'Instagram Reels accept MP4 or MOV video only.',
            },
          };
        }
        if (video.bytes && video.bytes.length > MAX_VIDEO_BYTES) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'Instagram Reels videos must be 50 MB or smaller for this POC.',
            },
          };
        }
        const videoUrl = imageUrlOf(video);
        if (!videoUrl) {
          return {
            status: 'pending',
            error: {
              code: 'validation_failed',
              message: 'Instagram needs a public HTTPS video URL to publish a Reel.',
            },
          };
        }
        try {
          const created = await graphFetch<{ id?: string }>({
            host,
            version,
            path: `${encodeURIComponent(igUserId)}/media`,
            token: cred.token,
            method: 'POST',
            form: {
              media_type: 'REELS',
              video_url: videoUrl,
              ...(text ? { caption: text } : {}),
            },
          });
          if (!created.id) {
            return {
              status: 'pending',
              error: {
                code: 'unknown_outcome',
                message:
                  'Instagram accepted the Reel request but returned no container id; verify before retrying.',
              },
            };
          }
          const containerId = String(created.id);
          await waitForContainer({
            host,
            version,
            token: cred.token,
            containerId,
            timeoutMs: REELS_CONTAINER_TIMEOUT_MS,
          });
          return await finishPublishedMedia({ host, version, igUserId, containerId, token: cred.token });
        } catch (error) {
          return failureFromInstagram(error, 'publishing the Reel');
        }
      }

      if (images.length === 0) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: 'Instagram needs at least one JPEG image or one MP4/MOV Reel video to publish.',
          },
        };
      }
      if (images.length > MAX_IMAGES) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message: `Instagram supports up to ${MAX_IMAGES} images per post in Relay.`,
          },
        };
      }
      for (const image of images) {
        if (!normalizeJpegType(image.contentType)) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'Instagram accepts JPEG images only.',
            },
          };
        }
        if (image.bytes && image.bytes.length > MAX_IMAGE_BYTES) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'Instagram images must be 8 MB or smaller.',
            },
          };
        }
        if (!imageUrlOf(image)) {
          return {
            status: 'pending',
            error: {
              code: 'validation_failed',
              message: 'Instagram needs a public HTTPS image URL for every attachment.',
            },
          };
        }
      }

      try {
        let containerId: string;
        if (images.length === 1) {
          const image = images[0]!;
          const created = await graphFetch<{ id?: string }>({
            host,
            version,
            path: `${encodeURIComponent(igUserId)}/media`,
            token: cred.token,
            method: 'POST',
            form: {
              image_url: imageUrlOf(image)!,
              ...(text ? { caption: text } : {}),
            },
          });
          if (!created.id) {
            return {
              status: 'pending',
              error: {
                code: 'unknown_outcome',
                message: 'Instagram accepted the request but returned no container id; verify before retrying.',
              },
            };
          }
          containerId = String(created.id);
          await waitForContainer({ host, version, token: cred.token, containerId });
        } else {
          const childIds: string[] = [];
          for (const image of images) {
            const child = await graphFetch<{ id?: string }>({
              host,
              version,
              path: `${encodeURIComponent(igUserId)}/media`,
              token: cred.token,
              method: 'POST',
              form: {
                image_url: imageUrlOf(image)!,
                is_carousel_item: 'true',
              },
            });
            if (!child.id) {
              return {
                status: 'pending',
                error: {
                  code: 'unknown_outcome',
                  message:
                    'Instagram accepted a carousel image but returned no container id; nothing was published.',
                },
              };
            }
            childIds.push(String(child.id));
            await waitForContainer({
              host,
              version,
              token: cred.token,
              containerId: String(child.id),
              timeoutMs: 30_000,
            });
          }
          const parent = await graphFetch<{ id?: string }>({
            host,
            version,
            path: `${encodeURIComponent(igUserId)}/media`,
            token: cred.token,
            method: 'POST',
            form: {
              media_type: 'CAROUSEL',
              children: childIds.join(','),
              ...(text ? { caption: text } : {}),
            },
          });
          if (!parent.id) {
            return {
              status: 'pending',
              error: {
                code: 'unknown_outcome',
                message:
                  'Instagram accepted the carousel but returned no container id; nothing was published.',
              },
            };
          }
          containerId = String(parent.id);
          await waitForContainer({ host, version, token: cred.token, containerId });
        }

        return await finishPublishedMedia({ host, version, igUserId, containerId, token: cred.token });
      } catch (error) {
        return failureFromInstagram(error, 'publishing the post');
      }
    },
  },

  inbox: {
    async listConversations() {
      return { items: [] };
    },

    async listMessages() {
      return { items: [] };
    },

    async lookupParticipant(_acct, cred, participantRef) {
      const ref = String(participantRef ?? '').trim();
      if (!ref) return null;
      const host = graphHostFor(cred);
      const version = versionFor(cred);
      const read = (fields: string) =>
        graphFetch<{
          name?: string;
          username?: string;
          profile_pic?: string;
          profile_picture_url?: string;
        }>({
          host,
          version,
          path: encodeURIComponent(ref),
          token: cred.token,
          query: { fields },
        });
      try {
        let data: {
          name?: string;
          username?: string;
          profile_pic?: string;
          profile_picture_url?: string;
        };
        try {
          data = await read('name,username,profile_pic');
        } catch (error) {
          if (
            error instanceof InstagramApiError &&
            (error.graphCode === 100 || error.httpStatus === 400)
          ) {
            data = await read('username,name');
          } else {
            throw error;
          }
        }
        const username = data.username?.trim() || '';
        const name = data.name?.trim() || '';
        const avatar = data.profile_pic || data.profile_picture_url || '';
        return {
          ...(name ? { name } : {}),
          handle: username || ref,
          platformUserRef: ref,
          ...(avatar ? { avatarUrl: avatar } : {}),
        };
      } catch {
        return null;
      }
    },

    async send(_acct, cred, conv, msg) {
      const igUserId = accountRefFrom(cred);
      const host = graphHostFor(cred);
      const version = versionFor(cred);
      const text = (msg.text ?? '').trim();
      if (!text) throw new ValidationFailed('Message text is required.');
      if ([...text].length > MAX_MESSAGE_LENGTH) {
        throw new ValidationFailed(
          `Instagram messages are limited to ${MAX_MESSAGE_LENGTH} characters.`
        );
      }
      const recipientId = String(conv.ref ?? '').trim();
      if (!recipientId) throw new ValidationFailed('Conversation is missing an Instagram recipient.');

      try {
        const data = await graphFetch<{ message_id?: string; id?: string }>({
          host,
          version,
          path: `${encodeURIComponent(igUserId)}/messages`,
          token: cred.token,
          method: 'POST',
          json: {
            recipient: { id: recipientId },
            message: { text },
          },
        });
        const ref = data.message_id ?? data.id;
        if (!ref) {
          throw new ProviderUnavailable('Instagram accepted the message but returned no message id.');
        }
        return { ref: String(ref), status: 'sent' as const };
      } catch (error) {
        if (error instanceof InstagramApiError) {
          if (error.graphCode === 190 || error.httpStatus === 401) {
            throw new AuthExpired('Instagram rejected the access token. Reconnect the account.');
          }
          if (error.graphCode === 10 || error.graphCode === 200 || error.httpStatus === 403) {
            throw new PlatformLimitation(`Instagram refused the reply: ${error.message}`);
          }
          if (error.httpStatus >= 500 || error.httpStatus === 429) {
            throw new ProviderUnavailable(`Instagram is unavailable: ${error.message}`);
          }
          throw new Error(`Instagram refused the reply: ${error.message}`);
        }
        throw error;
      }
    },
  },

  webhook: {
    verify(raw: Buffer, headers: Headers, secret: string): boolean {
      return verifyWhatsAppSignature(
        secret,
        raw,
        headers.get('x-hub-signature-256') ?? undefined
      );
    },

    parse(raw: Buffer, _headers: Headers): NormalizedEvent[] {
      let envelope: {
        object?: unknown;
        entry?: Array<{ id?: unknown; messaging?: unknown[] }>;
      };
      try {
        envelope = JSON.parse(raw.toString('utf8')) as typeof envelope;
      } catch {
        return [];
      }
      if (!envelope || envelope.object !== 'instagram' || !Array.isArray(envelope.entry)) {
        return [];
      }

      const events: NormalizedEvent[] = [];
      for (const entry of envelope.entry) {
        const igUserId = entry?.id !== undefined && entry?.id !== null ? String(entry.id) : '';
        if (!igUserId || !Array.isArray(entry.messaging)) continue;

        for (const rawEvent of entry.messaging) {
          if (!rawEvent || typeof rawEvent !== 'object') continue;
          const item = rawEvent as {
            sender?: { id?: unknown };
            recipient?: { id?: unknown };
            timestamp?: unknown;
            message?: {
              mid?: unknown;
              text?: unknown;
              is_echo?: unknown;
              attachments?: Array<{ type?: unknown; payload?: Record<string, unknown> }>;
            };
            delivery?: { mids?: unknown[] };
            read?: { watermark?: unknown };
          };
          const timestamp = Number(item.timestamp);
          const millis =
            Number.isFinite(timestamp) && timestamp > 0
              ? timestamp > 1_000_000_000_000
                ? timestamp
                : timestamp * 1000
              : Date.now();
          const occurredAt = new Date(millis).toISOString();
          const senderId =
            item.sender?.id !== undefined && item.sender?.id !== null
              ? String(item.sender.id)
              : '';
          const recipientId =
            item.recipient?.id !== undefined && item.recipient?.id !== null
              ? String(item.recipient.id)
              : '';

          if (item.message) {
            const mid =
              item.message.mid !== undefined && item.message.mid !== null
                ? String(item.message.mid)
                : '';
            if (!mid) continue;
            const isEcho = Boolean(item.message.is_echo);
            const threadRef = isEcho ? recipientId : senderId;
            if (!threadRef) continue;
            const attachments: Attachment[] | undefined = Array.isArray(
              item.message.attachments
            )
              ? item.message.attachments.map((attachment) => ({
                  kind:
                    attachment.type === 'image'
                      ? ('image' as const)
                      : attachment.type === 'video'
                        ? ('video' as const)
                        : attachment.type === 'audio'
                          ? ('audio' as const)
                          : ('document' as const),
                  url:
                    typeof attachment.payload?.url === 'string'
                      ? attachment.payload.url
                      : undefined,
                }))
              : undefined;
            events.push({
              eventId: `ig:${igUserId}:msg:${mid}`,
              platform: 'instagram',
              accountRef: igUserId,
              kind: 'message.created',
              occurredAt,
              conversation: {
                ref: threadRef,
                participant: { platformUserRef: threadRef, handle: threadRef },
              },
              message: {
                ref: mid,
                direction: isEcho ? 'outbound' : 'inbound',
                text: typeof item.message.text === 'string' ? item.message.text : undefined,
                status: isEcho ? 'sent' : 'received',
                messageType: attachments?.length ? 'attachment' : 'text',
                ...(attachments?.length ? { attachments } : {}),
              },
            });
            continue;
          }

          if (item.delivery && Array.isArray(item.delivery.mids)) {
            for (const rawMid of item.delivery.mids) {
              const mid = String(rawMid ?? '');
              if (!mid) continue;
              events.push({
                eventId: `ig:${igUserId}:delivery:${mid}`,
                platform: 'instagram',
                accountRef: igUserId,
                kind: 'message.status_changed',
                occurredAt,
                conversation: { ref: recipientId || senderId },
                message: { ref: mid, direction: 'outbound', status: 'delivered' },
              });
            }
          }
        }
      }
      return events;
    },
  },

  limits: { velocityPerHour: 25, dailyCap: 50 },
};

export const INSTAGRAM_DEFAULT_SCOPES = DEFAULT_SCOPES;

/** Reply publicly to an Instagram comment as the connected professional account. */
export async function replyToInstagramComment(input: {
  commentId: string;
  accessToken: string;
  version?: string;
  loginFlow?: string | null;
  message: string;
}): Promise<{ commentId: string }> {
  const message = input.message.trim();
  if (!message) throw new ValidationFailed('Reply text is required.');
  if ([...message].length > MAX_CAPTION_LENGTH) {
    throw new ValidationFailed(
      `Instagram comment replies are limited to ${MAX_CAPTION_LENGTH} characters.`
    );
  }
  const version =
    input.version ??
    ((process.env.INSTAGRAM_GRAPH_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION);
  const host =
    String(input.loginFlow ?? '').toLowerCase() === 'unified' ? FACEBOOK_GRAPH_HOST : GRAPH_HOST;
  try {
    const data = await graphFetch<{ id?: string }>({
      host,
      version,
      path: `${encodeURIComponent(input.commentId)}/replies`,
      token: input.accessToken,
      method: 'POST',
      form: { message },
    });
    if (!data.id) {
      throw new ProviderUnavailable('Instagram accepted the reply but returned no id.');
    }
    return { commentId: String(data.id) };
  } catch (error) {
    if (error instanceof InstagramApiError) {
      if (error.graphCode === 190 || error.httpStatus === 401) {
        throw new AuthExpired('Instagram rejected the access token. Reconnect the account.');
      }
      if (error.graphCode === 10 || error.graphCode === 200 || error.httpStatus === 403) {
        throw new PlatformLimitation(`Instagram refused the comment reply: ${error.message}`);
      }
      if (error.httpStatus >= 500 || error.httpStatus === 429) {
        throw new ProviderUnavailable(`Instagram is unavailable: ${error.message}`);
      }
      throw new Error(`Instagram refused the comment reply: ${error.message}`);
    }
    throw error;
  }
}
