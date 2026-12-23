import crypto from 'node:crypto';
import { verifyWhatsAppSignature } from '@relay/core';
import type {
  Account,
  AccountHealth,
  AdapterCapabilities,
  Credential,
  ConnectCtx,
  ConnectedAccount,
  NormalizedEvent,
  PlatformAdapter,
  PublishResult,
  PostDraft,
  PostTarget,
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
 * Facebook Pages — publishing through the versioned Meta Graph API.
 *
 * Only authorised Pages are supported (never personal timelines). OAuth
 * discovers Pages on the server; the user explicitly selects Pages in Channels,
 * and each selected Page becomes one Relay account holding its encrypted Page
 * token. Publishing uses appsecret_proof and internally constructed Graph
 * paths only.
 */

const GRAPH_HOST = 'https://graph.facebook.com';
const GRAPH_VIDEO_HOST = 'https://graph-video.facebook.com';
const REEL_UPLOAD_HOST = 'rupload.facebook.com';
const DEFAULT_VERSION = 'v27.0';
const DEFAULT_SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 63206;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_VIDEO_TITLE_LENGTH = 255;
const REEL_STATUS_TIMEOUT_MS = 180_000;
const REEL_POLL_INTERVAL_MS = 3_000;
const VIDEO_UPLOAD_TIMEOUT_MS = 300_000;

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

function graphVideoUrl(
  config: Pick<FacebookAppConfig, 'version'>,
  path: string,
  params?: Record<string, string>
): URL {
  const cleanPath = path.replace(/^\/+/, '');
  if (!cleanPath || cleanPath.includes('..') || /^https?:/i.test(cleanPath)) {
    throw new ValidationFailed('Invalid Facebook video API path.');
  }
  const url = new URL(`${GRAPH_VIDEO_HOST}/${config.version}/${cleanPath}`);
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

export interface FacebookSubscriptionSyncResult {
  subscribed: boolean;
  appId?: string;
  fields: string[];
}

/**
 * Merge desired Page webhook fields with the Page's existing subscriptions and
 * verify the result. Existing fields used by other capabilities are preserved.
 */
export async function syncFacebookPageSubscriptions(input: {
  pageId: string;
  pageToken: string;
  appSecret?: string;
  appId?: string;
  version?: string;
  desiredFields: string[];
}): Promise<FacebookSubscriptionSyncResult> {
  const version =
    input.version ?? ((process.env.FACEBOOK_GRAPH_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION);
  const proof = input.appSecret ? appSecretProof(input.pageToken, input.appSecret) : '';
  const params = proof ? { appsecret_proof: proof } : undefined;
  const path = `${encodeURIComponent(input.pageId)}/subscribed_apps`;

  const read = async () => {
    const response = await fetch(graphUrl({ version }, path, params), {
      headers: { authorization: `Bearer ${input.pageToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
    return parseGraph<{
      data?: Array<{ id?: string; subscribed_fields?: string[] }>;
    }>(response);
  };

  const before = await read();
  const existing = input.appId
    ? before.data?.find((record) => String(record.id) === input.appId)
    : before.data?.[0];
  const merged = [
    ...new Set([...(existing?.subscribed_fields ?? []), ...input.desiredFields]),
  ].filter(Boolean);

  const body = new URLSearchParams();
  body.set('subscribed_fields', merged.join(','));
  if (proof) body.set('appsecret_proof', proof);
  let response: Response;
  try {
    response = await fetch(graphUrl({ version }, path), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${input.pageToken}`,
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
  } catch (error) {
    throw new ProviderUnavailable(`Facebook subscription request failed: ${(error as Error).message}`);
  }
  const posted = await parseGraph<{ success?: boolean }>(response);
  if (posted.success === false) {
    throw new Error('Facebook refused the Page webhook subscription.');
  }

  const after = await read();
  const record = input.appId
    ? after.data?.find((entry) => String(entry.id) === input.appId)
    : after.data?.[0];
  const actual = record?.subscribed_fields ?? [];
  return {
    subscribed: input.desiredFields.every((field) => actual.includes(field)),
    ...(record?.id ? { appId: String(record.id) } : {}),
    fields: actual,
  };
}

export interface FacebookAppSubscriptionSyncResult {
  object: 'page';
  active: boolean;
  callbackUrl: string;
  fields: string[];
}

/**
 * Merge fields on the Meta app-level `page` webhook subscription.
 *
 * Page-level subscribed_apps alone is not enough: Meta only delivers a webhook
 * field (for example `feed` for post comments) when the app-level subscription
 * for object=page also includes that field.
 */
export async function syncFacebookAppSubscriptions(input: {
  appId: string;
  appSecret: string;
  callbackUrl: string;
  verifyToken: string;
  desiredFields: string[];
  version?: string;
}): Promise<FacebookAppSubscriptionSyncResult> {
  if (!input.appId || !input.appSecret) {
    throw new ValidationFailed('Meta App ID and App Secret are required to update app webhooks.');
  }
  if (!/^https:\/\//i.test(input.callbackUrl)) {
    throw new ValidationFailed('A public HTTPS webhook callback URL is required.');
  }
  if (!input.verifyToken) {
    throw new ValidationFailed(
      'FACEBOOK_WEBHOOK_VERIFY_TOKEN is not set, so the app webhook cannot be updated.'
    );
  }

  const version =
    input.version ?? ((process.env.FACEBOOK_GRAPH_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION);
  const appToken = `${input.appId}|${input.appSecret}`;
  const path = `${encodeURIComponent(input.appId)}/subscriptions`;

  const readSubscriptions = async () => {
    let response: Response;
    try {
      response = await fetch(
        graphUrl({ version }, path, { access_token: appToken }).toString(),
        {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(15_000),
          redirect: 'error',
        }
      );
    } catch (error) {
      throw new ProviderUnavailable(`Meta subscription check failed: ${(error as Error).message}`);
    }
    return parseGraph<{
      data?: Array<{
        object?: string;
        callback_url?: string;
        active?: boolean;
        fields?: Array<{ name?: string }>;
      }>;
    }>(response);
  };

  const before = await readSubscriptions();
  const existingPage = before.data?.find((row) => row.object === 'page');
  const existingFields = (existingPage?.fields ?? [])
    .map((field) => field.name)
    .filter((name): name is string => Boolean(name));
  const fields = [...new Set([...existingFields, ...input.desiredFields])].filter(Boolean);

  const body = new URLSearchParams();
  body.set('object', 'page');
  body.set('callback_url', input.callbackUrl);
  body.set('verify_token', input.verifyToken);
  body.set('fields', fields.join(','));
  body.set('access_token', appToken);

  let response: Response;
  try {
    response = await fetch(graphUrl({ version }, path).toString(), {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
  } catch (error) {
    throw new ProviderUnavailable(`Meta app webhook update failed: ${(error as Error).message}`);
  }
  const posted = await parseGraph<{ success?: boolean }>(response);
  if (posted.success === false) {
    throw new Error('Meta refused the app-level Page webhook subscription.');
  }

  const after = await readSubscriptions();
  const pageRow = after.data?.find((row) => row.object === 'page');
  const actual = (pageRow?.fields ?? [])
    .map((field) => field.name)
    .filter((name): name is string => Boolean(name));
  return {
    object: 'page',
    active: Boolean(pageRow?.active),
    callbackUrl: pageRow?.callback_url ?? input.callbackUrl,
    fields: actual,
  };
}

export interface FacebookFetchedComment {
  postId: string;
  commentId: string;
  parentId: string | null;
  authorId: string | null;
  authorName: string | null;
  message: string | null;
  createdTime: string | null;
  permalinkUrl: string | null;
}

/**
 * Read recent Page posts and their comments directly from Graph. Used as a
 * backfill and polling fallback when Meta does not deliver a feed webhook for a
 * comment (for example comments authored by the Page itself).
 */
export async function fetchFacebookComments(input: {
  pageId: string;
  pageToken: string;
  appSecret?: string;
  version?: string;
  postLimit?: number;
  commentsPerPost?: number;
}): Promise<FacebookFetchedComment[]> {
  const version =
    input.version ?? ((process.env.FACEBOOK_GRAPH_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION);
  const proof = input.appSecret ? appSecretProof(input.pageToken, input.appSecret) : '';
  const postLimit = Math.min(Math.max(input.postLimit ?? 25, 1), 50);
  const commentsPerPost = Math.min(Math.max(input.commentsPerPost ?? 100, 1), 100);
  const params: Record<string, string> = {
    limit: String(postLimit),
    fields: `id,created_time,comments.limit(${commentsPerPost}){id,message,from,created_time,parent,permalink_url}`,
  };
  if (proof) params.appsecret_proof = proof;

  let response: Response;
  try {
    response = await fetch(
      graphUrl({ version }, `${encodeURIComponent(input.pageId)}/posts`, params).toString(),
      {
        headers: { authorization: `Bearer ${input.pageToken}`, accept: 'application/json' },
        signal: AbortSignal.timeout(20_000),
        redirect: 'error',
      }
    );
  } catch (error) {
    throw new ProviderUnavailable(`No response from Facebook: ${(error as Error).message}`);
  }

  try {
    const data = await parseGraph<{
      data?: Array<{
        id?: string;
        comments?: {
          data?: Array<{
            id?: string;
            message?: string;
            created_time?: string;
            permalink_url?: string;
            parent?: { id?: string };
            from?: { id?: string; name?: string };
          }>;
        };
      }>;
    }>(response);
    const comments: FacebookFetchedComment[] = [];
    for (const post of data.data ?? []) {
      const postId = post.id ? String(post.id) : '';
      if (!postId) continue;
      for (const comment of post.comments?.data ?? []) {
        const commentId = comment.id ? String(comment.id) : '';
        if (!commentId) continue;
        comments.push({
          postId,
          commentId,
          parentId: comment.parent?.id ? String(comment.parent.id) : null,
          authorId: comment.from?.id ? String(comment.from.id) : null,
          authorName: comment.from?.name ? String(comment.from.name) : null,
          message: typeof comment.message === 'string' ? comment.message : null,
          createdTime: comment.created_time ? String(comment.created_time) : null,
          permalinkUrl:
            typeof comment.permalink_url === 'string' && comment.permalink_url
              ? comment.permalink_url
              : null,
        });
      }
    }
    return comments;
  } catch (error) {
    if (error instanceof GraphApiError) {
      if (error.graphCode === 190 || error.httpStatus === 401) {
        throw new AuthExpired('Facebook rejected the Page token. Reconnect the Page to read comments.');
      }
      if (error.graphCode === 10 || error.graphCode === 200 || error.httpStatus === 403) {
        throw new PlatformLimitation(`Facebook refused to read comments: ${error.message}`);
      }
      if (error.httpStatus >= 500 || error.httpStatus === 429) {
        throw new ProviderUnavailable(`Facebook is unavailable: ${error.message}`);
      }
      throw new Error(`Facebook refused to read comments: ${error.message}`);
    }
    throw error;
  }
}

/** Reply publicly to an existing Facebook Page comment. */
export async function replyToFacebookComment(input: {
  commentId: string;
  pageToken: string;
  appSecret?: string;
  version?: string;
  message: string;
}): Promise<{ commentId: string }> {
  const message = input.message.trim();
  if (!message) throw new ValidationFailed('Reply text is required.');
  if ([...message].length > 8000) {
    throw new ValidationFailed('Facebook comment replies are limited to 8000 characters.');
  }
  const version =
    input.version ?? ((process.env.FACEBOOK_GRAPH_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION);
  const proof = input.appSecret ? appSecretProof(input.pageToken, input.appSecret) : '';
  const body = new URLSearchParams({ message });
  if (proof) body.set('appsecret_proof', proof);

  let response: Response;
  try {
    response = await fetch(
      graphUrl({ version }, `${encodeURIComponent(input.commentId)}/comments`).toString(),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${input.pageToken}`,
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
        signal: AbortSignal.timeout(20_000),
        redirect: 'error',
      }
    );
  } catch (error) {
    throw new ProviderUnavailable(`No response from Facebook: ${(error as Error).message}`);
  }

  try {
    const data = await parseGraph<{ id?: string }>(response);
    if (!data.id) {
      throw new ProviderUnavailable('Facebook accepted the comment reply but returned no id.');
    }
    return { commentId: String(data.id) };
  } catch (error) {
    if (error instanceof GraphApiError) {
      if (error.graphCode === 190 || error.httpStatus === 401) {
        throw new AuthExpired('Facebook rejected the Page token. Reconnect the Page.');
      }
      if (error.graphCode === 10 || error.graphCode === 200 || error.httpStatus === 403) {
        throw new PlatformLimitation(`Facebook refused the comment reply: ${error.message}`);
      }
      if (error.httpStatus >= 500 || error.httpStatus === 429) {
        throw new ProviderUnavailable(`Facebook is unavailable: ${error.message}`);
      }
      throw new Error(`Facebook refused the comment reply: ${error.message}`);
    }
    throw error;
  }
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

const REEL_ERROR_HINTS: Record<number, string> = {
  1363040: 'Reels need an aspect ratio between 16:9 and 9:16 (9:16 is recommended).',
  1363127: 'Reels need at least 540x960 resolution (1080x1920 recommended).',
  1363128: 'Reels must be between 3 and 90 seconds long.',
  1363129: 'Reels must have a frame rate between 24 and 60 fps.',
};

function failureFromGraph(error: unknown, action: string): PublishResult {
  if (error instanceof GraphApiError) {
    const code = error.graphCode;
    const reelHint = code !== undefined ? REEL_ERROR_HINTS[code] : undefined;
    if (reelHint) {
      return {
        status: 'pending',
        error: {
          code: 'platform_limitation',
          message: `Facebook rejected the Reel: ${error.message} ${reelHint}`,
        },
      };
    }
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

function fallbackFacebookPostUrl(pageId: string, ref: string): string {
  if (ref.includes('_')) {
    const postSuffix = ref.slice(ref.lastIndexOf('_') + 1);
    return `https://www.facebook.com/${encodeURIComponent(pageId)}/posts/${encodeURIComponent(postSuffix)}`;
  }
  return `https://www.facebook.com/${encodeURIComponent(ref)}`;
}

/**
 * Fetch the canonical public permalink for a Page post. Graph's permalink_url
 * uses the Page's public post path (not PageId_PostId), which is what users can
 * actually open when logged into Facebook.
 */
async function resolveFacebookPostUrl(input: {
  version: string;
  token: string;
  proof: string;
  pageId: string;
  ref: string;
  fallbackUrl?: string;
}): Promise<string> {
  try {
    const params: Record<string, string> = { fields: 'permalink_url' };
    if (input.proof) params.appsecret_proof = input.proof;
    const response = await fetch(
      graphUrl({ version: input.version }, encodeURIComponent(input.ref), params).toString(),
      {
        headers: { authorization: `Bearer ${input.token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      }
    );
    const data = await parseGraph<{ permalink_url?: string }>(response);
    if (data.permalink_url) return data.permalink_url;
  } catch {
    // Fall back to a constructed Page post URL below.
  }
  return input.fallbackUrl ?? fallbackFacebookPostUrl(input.pageId, input.ref);
}

const FACEBOOK_TAG_ID = /^\d{5,25}$/;
const FACEBOOK_MAX_TAGS = 10;

interface FacebookTaggedPerson {
  id: string;
  x: number;
  y: number;
  imageIndex: number;
}

function normalizeFacebookTargetTags(options: Record<string, unknown> | undefined): {
  ok: boolean;
  tags: FacebookTaggedPerson[];
  placeId: string;
  error?: string;
} {
  let raw: unknown = options?.facebookTags;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) {
      raw = [];
    } else {
      try {
        raw = JSON.parse(text);
      } catch {
        return { ok: false, tags: [], placeId: '', error: 'Facebook tag people data is invalid.' };
      }
    }
  }
  const placeRaw =
    options?.placeId === undefined || options?.placeId === null
      ? ''
      : String(options.placeId).trim();
  if (placeRaw && !FACEBOOK_TAG_ID.test(placeRaw)) {
    return {
      ok: false,
      tags: [],
      placeId: '',
      error: 'Enter a valid numeric Facebook Place / Location Page ID.',
    };
  }
  if (raw === undefined || raw === null) return { ok: true, tags: [], placeId: placeRaw };
  if (!Array.isArray(raw)) {
    return { ok: false, tags: [], placeId: placeRaw, error: 'Facebook tags must be a list.' };
  }

  const tags: FacebookTaggedPerson[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      return { ok: false, tags: [], placeId: placeRaw, error: 'Each Facebook tag must have a user ID.' };
    }
    const item = entry as Record<string, unknown>;
    const id = String(item.id ?? '').trim();
    if (!FACEBOOK_TAG_ID.test(id)) {
      return {
        ok: false,
        tags: [],
        placeId: placeRaw,
        error: 'Each Facebook tag needs a numeric Facebook user ID.',
      };
    }
    if (seen.has(id)) continue;
    seen.add(id);
    const x = item.x === undefined || item.x === null || item.x === '' ? 50 : Number(item.x);
    const y = item.y === undefined || item.y === null || item.y === '' ? 50 : Number(item.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 100 || y < 0 || y > 100) {
      return {
        ok: false,
        tags: [],
        placeId: placeRaw,
        error: 'Facebook tag coordinates must be between 0 and 100.',
      };
    }
    const rawIndex =
      item.imageIndex === undefined || item.imageIndex === null || item.imageIndex === ''
        ? 0
        : Number(item.imageIndex);
    if (!Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex > 9) {
      return { ok: false, tags: [], placeId: placeRaw, error: 'Facebook tag image index is invalid.' };
    }
    tags.push({ id, x, y, imageIndex: rawIndex });
    if (tags.length > FACEBOOK_MAX_TAGS) {
      return {
        ok: false,
        tags: [],
        placeId: placeRaw,
        error: `Facebook allows up to ${FACEBOOK_MAX_TAGS} tagged people per post in Relay.`,
      };
    }
  }
  return { ok: true, tags, placeId: placeRaw };
}

function facebookPhotoTagsJson(
  tags: FacebookTaggedPerson[],
  imageIndex: number
): string | null {
  const selected = tags.filter((tag) => tag.imageIndex === imageIndex);
  if (selected.length === 0) return null;
  return JSON.stringify(
    selected.map((tag) => ({
      tag_uid: tag.id,
      x: tag.x,
      y: tag.y,
    }))
  );
}

/**
 * Meta rejects tag payloads in several ways (e.g. "#100 The global id X is not
 * allowed for this call", non-taggable users, invalid place, tag permissions).
 * Those failures must not stop the base post from publishing. Auth, rate-limit
 * and transient/server failures are excluded so the worker can retry normally.
 */
function isFacebookTagRejection(error: unknown): error is GraphApiError {
  if (!(error instanceof GraphApiError)) return false;
  const code = error.graphCode;
  if (
    code === 190 ||
    code === 4 ||
    code === 17 ||
    code === 32 ||
    code === 613 ||
    error.httpStatus === 401 ||
    error.httpStatus === 403 ||
    error.httpStatus === 429 ||
    error.httpStatus >= 500
  ) {
    return false;
  }
  const message = error.message.toLowerCase();
  if (code === 10 || code === 200) return true;
  if (code === 100 && /tag|global id|place|taggable|not allowed|permission|param/.test(message)) {
    return true;
  }
  return /tag|global id|taggable|place/.test(message);
}

function facebookTagWarning(error: unknown): NonNullable<PublishResult['warning']> {
  const reason =
    error instanceof Error && error.message
      ? error.message
      : 'Facebook rejected the tag data.';
  return { code: 'tag_not_applied', message: `Published without tags: ${reason}` };
}

function videoFileName(media: ResolvedMedia): string {
  if (media.filename) return media.filename;
  const type = (media.contentType ?? '').toLowerCase();
  return `relay-video.${type === 'video/quicktime' ? 'mov' : 'mp4'}`;
}

interface ReelStatusPayload {
  status?: {
    video_status?: string;
    uploading_phase?: {
      status?: string;
      bytes_transfered?: number | string;
    };
    processing_phase?: {
      status?: string;
      error?: { message?: string };
    };
    publishing_phase?: {
      status?: string;
      error?: { message?: string };
      publish_status?: string;
    };
  };
}

async function readReelStatus(input: {
  version: string;
  pageToken: string;
  proof: string;
  videoId: string;
}): Promise<ReelStatusPayload> {
  const params: Record<string, string> = { fields: 'status' };
  if (input.proof) params.appsecret_proof = input.proof;
  const response = await fetch(
    graphUrl({ version: input.version }, encodeURIComponent(input.videoId), params).toString(),
    {
      headers: { authorization: `Bearer ${input.pageToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
      redirect: 'error',
    }
  );
  return parseGraph<ReelStatusPayload>(response);
}

async function publishFacebookPageVideo(input: {
  version: string;
  pageId: string;
  pageToken: string;
  proof: string;
  title: string;
  description: string;
  video: ResolvedMedia;
}): Promise<PublishResult> {
  const form = new FormData();
  form.append(
    'source',
    new Blob([new Uint8Array(input.video.bytes!)], {
      type: (input.video.contentType ?? '').toLowerCase(),
    }),
    videoFileName(input.video)
  );
  if (input.title) form.append('title', input.title);
  if (input.description) form.append('description', input.description);
  form.append('published', 'true');
  if (input.proof) form.append('appsecret_proof', input.proof);

  const response = await fetch(
    graphVideoUrl({ version: input.version }, `${encodeURIComponent(input.pageId)}/videos`).toString(),
    {
      method: 'POST',
      headers: { authorization: `Bearer ${input.pageToken}` },
      body: form,
      signal: AbortSignal.timeout(VIDEO_UPLOAD_TIMEOUT_MS),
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
        message: 'Facebook accepted the video but returned no id; verify before retrying.',
      },
    };
  }
  const platformUrl = await resolveFacebookPostUrl({
    version: input.version,
    token: input.pageToken,
    proof: input.proof,
    pageId: input.pageId,
    ref,
  });
  return { status: 'published', platformPostRef: ref, platformUrl };
}

function reelPollDelayMs(): number {
  const configured = Number(process.env.FACEBOOK_REEL_POLL_MS ?? REEL_POLL_INTERVAL_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : REEL_POLL_INTERVAL_MS;
}

async function publishFacebookReel(input: {
  version: string;
  pageId: string;
  pageToken: string;
  proof: string;
  title: string;
  description: string;
  isAiGenerated: boolean;
  video: ResolvedMedia;
}): Promise<PublishResult> {
  const config = { version: input.version };
  const reelsPath = `${encodeURIComponent(input.pageId)}/video_reels`;

  // Step 1 — start an upload session.
  const startBody = new URLSearchParams({ upload_phase: 'start' });
  if (input.proof) startBody.set('appsecret_proof', input.proof);
  const startResponse = await fetch(graphUrl(config, reelsPath).toString(), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${input.pageToken}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: startBody.toString(),
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  });
  const started = await parseGraph<{
    video_id?: string;
    upload_url?: string;
    success?: boolean;
    message?: string;
  }>(startResponse);
  const videoId = started.video_id ? String(started.video_id) : '';
  if (!videoId) {
    return {
      status: 'pending',
      error: {
        code: 'provider_unavailable',
        message: 'Facebook did not return a Reel video id; the Reel was not uploaded.',
      },
    };
  }

  let uploadUrl: URL;
  try {
    uploadUrl = new URL(
      started.upload_url || `https://${REEL_UPLOAD_HOST}/video-upload/${encodeURIComponent(videoId)}`
    );
  } catch {
    return {
      status: 'pending',
      error: { code: 'provider_rejected', message: 'Facebook returned an invalid Reel upload URL.' },
    };
  }
  if (uploadUrl.protocol !== 'https:' || uploadUrl.hostname !== REEL_UPLOAD_HOST) {
    return {
      status: 'pending',
      error: {
        code: 'provider_rejected',
        message: 'Facebook returned an unexpected Reel upload host; the upload was not attempted.',
      },
    };
  }

  // Step 2 — upload binary, resuming from bytes_transfered when interrupted.
  const bytes = input.video.bytes!;
  const uploadFromOffset = async (offset: number) => {
    const uploadResponse = await fetch(uploadUrl.toString(), {
      method: 'POST',
      headers: {
        authorization: `OAuth ${input.pageToken}`,
        offset: String(offset),
        file_size: String(bytes.length),
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array(bytes.subarray(offset)),
      signal: AbortSignal.timeout(VIDEO_UPLOAD_TIMEOUT_MS),
      redirect: 'error',
    });
    return parseGraph<{ success?: boolean; message?: string }>(uploadResponse);
  };

  try {
    const uploaded = await uploadFromOffset(0);
    if (uploaded.success === false) {
      return {
        status: 'pending',
        error: {
          code: 'provider_unavailable',
          message: `Facebook did not accept the Reel upload${uploaded.message ? `: ${uploaded.message}` : '.'}`,
        },
      };
    }
  } catch (firstError) {
    let resumeOffset = 0;
    try {
      const status = await readReelStatus({
        version: input.version,
        pageToken: input.pageToken,
        proof: input.proof,
        videoId,
      });
      const transferred = Number(status.status?.uploading_phase?.bytes_transfered ?? 0);
      if (Number.isFinite(transferred) && transferred > 0) resumeOffset = transferred;
    } catch {
      throw firstError;
    }
    if (resumeOffset <= 0 || resumeOffset >= bytes.length) throw firstError;
    const resumed = await uploadFromOffset(resumeOffset);
    if (resumed.success === false) {
      return {
        status: 'pending',
        error: {
          code: 'provider_unavailable',
          message: `Facebook did not accept the resumed Reel upload${resumed.message ? `: ${resumed.message}` : '.'}`,
        },
      };
    }
  }

  // Step 3 — wait for Meta to finish processing the uploaded video.
  const deadline = Date.now() + REEL_STATUS_TIMEOUT_MS;
  let ready = false;
  while (Date.now() < deadline) {
    const status = await readReelStatus({
      version: input.version,
      pageToken: input.pageToken,
      proof: input.proof,
      videoId,
    });
    const phase = status.status;
    const processingError =
      phase?.processing_phase?.error?.message || phase?.publishing_phase?.error?.message;
    if (processingError) {
      return {
        status: 'pending',
        error: {
          code: 'platform_limitation',
          message: `Facebook could not process the Reel: ${processingError}`,
        },
      };
    }
    if (phase?.video_status === 'error' || phase?.processing_phase?.status === 'error') {
      return {
        status: 'pending',
        error: {
          code: 'platform_limitation',
          message: 'Facebook could not process the Reel. Check the Reel video specifications and try again.',
        },
      };
    }
    if (phase?.video_status === 'ready') {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, reelPollDelayMs()));
  }
  if (!ready) {
    return {
      status: 'pending',
      error: {
        code: 'provider_unavailable',
        message: 'Facebook Reel processing timed out before publishing; try again.',
      },
    };
  }

  // Step 4 — publish the Reel.
  const finishBody = new URLSearchParams({
    upload_phase: 'finish',
    video_id: videoId,
    video_state: 'PUBLISHED',
  });
  if (input.description) finishBody.set('description', input.description);
  if (input.title) finishBody.set('title', input.title);
  if (input.isAiGenerated) finishBody.set('is_ai_generated', 'true');
  if (input.proof) finishBody.set('appsecret_proof', input.proof);
  const finishResponse = await fetch(graphUrl(config, reelsPath).toString(), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${input.pageToken}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: finishBody.toString(),
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  });
  const finished = await parseGraph<{
    success?: boolean;
    post_id?: string;
    video_id?: string;
    message?: string;
  }>(finishResponse);
  if (finished.success === false) {
    return {
      status: 'pending',
      error: {
        code: 'provider_rejected',
        message: `Facebook refused publishing the Reel${finished.message ? `: ${finished.message}` : '.'}`,
      },
    };
  }
  const postRef = finished.post_id ? String(finished.post_id) : videoId;
  const platformUrl = await resolveFacebookPostUrl({
    version: input.version,
    token: input.pageToken,
    proof: input.proof,
    pageId: input.pageId,
    ref: postRef,
    fallbackUrl: `https://www.facebook.com/reel/${encodeURIComponent(videoId)}`,
  });
  return { status: 'published', platformPostRef: postRef, platformUrl };
}

export const facebookAdapter: PlatformAdapter = {
  key: 'facebook',

  capabilities: {
    publish: true,
    inbox: true,
    analytics: false,
    media: { maxItems: MAX_IMAGES, images: true, video: true, maxBytes: MAX_IMAGE_BYTES },
    postTypes: ['text', 'image', 'video'],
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
      perMessageStatus: true,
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
      const tagOptions = normalizeFacebookTargetTags(target.options);
      if (!tagOptions.ok) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: tagOptions.error ?? 'Invalid Facebook tag options.',
          },
        };
      }
      const peopleTags = tagOptions.tags;
      const placeId = tagOptions.placeId;

      if (videoMedia.length > 0) {
        const nonVideoMedia = (media ?? []).filter(
          (item) =>
            Boolean(item.bytes && item.bytes.length > 0) &&
            !(item.contentType ?? '').toLowerCase().startsWith('video/')
        );
        if (videoMedia.length > 1) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'Facebook supports one video per post in Relay.',
            },
          };
        }
        if (nonVideoMedia.length > 0) {
          return {
            status: 'pending',
            error: {
              code: 'validation_failed',
              message: 'Facebook video posts cannot be mixed with images, PDFs or other media.',
            },
          };
        }
        if (link) {
          return {
            status: 'pending',
            error: {
              code: 'validation_failed',
              message: 'Facebook video posts cannot include a link.',
            },
          };
        }
        if (peopleTags.length > 0) {
          return {
            status: 'pending',
            error: {
              code: 'validation_failed',
              message: 'People tags are not supported on Facebook video or Reel posts.',
            },
          };
        }
        if ([...text].length > MAX_MESSAGE_LENGTH) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: `Facebook video descriptions are limited to ${MAX_MESSAGE_LENGTH} characters.`,
            },
          };
        }
        const video = videoMedia[0]!;
        const videoContentType = (video.contentType ?? '').toLowerCase();
        if (videoContentType !== 'video/mp4' && videoContentType !== 'video/quicktime') {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'Facebook accepts MP4 or MOV videos only.',
            },
          };
        }
        if (!video.bytes || video.bytes.length === 0) {
          return {
            status: 'pending',
            error: { code: 'validation_failed', message: 'The Facebook video is empty.' },
          };
        }
        if (video.bytes.length > MAX_VIDEO_BYTES) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'Facebook videos must be 50 MB or smaller for this POC.',
            },
          };
        }
        const rawVideoType = String(target.options?.videoType ?? 'video').trim().toLowerCase() || 'video';
        if (rawVideoType !== 'video' && rawVideoType !== 'reel') {
          return {
            status: 'pending',
            error: {
              code: 'validation_failed',
              message: 'Choose Page video or Reel for Facebook video posts.',
            },
          };
        }
        const title = String(target.options?.title ?? '').trim();
        if ([...title].length > MAX_VIDEO_TITLE_LENGTH) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: `Facebook video titles must be ${MAX_VIDEO_TITLE_LENGTH} characters or fewer.`,
            },
          };
        }
        const isAiGenerated = target.options?.isAiGenerated === true;
        try {
          if (rawVideoType === 'reel') {
            return await publishFacebookReel({
              version,
              pageId,
              pageToken,
              proof,
              title,
              description: text,
              isAiGenerated,
              video,
            });
          }
          return await publishFacebookPageVideo({
            version,
            pageId,
            pageToken,
            proof,
            title,
            description: text,
            video,
          });
        } catch (error) {
          return failureFromGraph(
            error,
            rawVideoType === 'reel' ? 'publishing the Reel' : 'publishing the Facebook video'
          );
        }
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
      if (peopleTags.length > 0 && imageMedia.length === 0 && !placeId) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message:
              'Facebook requires a Location / Place Page ID when tagging people in a text or link post.',
          },
        };
      }
      // Tags targeting an out-of-range image index fall back to the first photo.
      const photoTags = imageMedia.length
        ? peopleTags.map((tag) => ({
            ...tag,
            imageIndex: tag.imageIndex < imageMedia.length ? tag.imageIndex : 0,
          }))
        : [];

      const feedPath = `${encodeURIComponent(pageId)}/feed`;
      try {
        if (imageMedia.length === 0) {
          const sendFeed = async (includeTags: boolean) => {
            const form = new URLSearchParams();
            if (text) form.set('message', text);
            if (link) form.set('link', link);
            if (includeTags && peopleTags.length > 0) {
              form.set('tags', peopleTags.map((tag) => tag.id).join(','));
            }
            if (includeTags && placeId) form.set('place', placeId);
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
            return parseGraph<{ id?: string }>(response);
          };
          let tagWarning: PublishResult['warning'];
          let data: { id?: string };
          if (peopleTags.length > 0) {
            try {
              data = await sendFeed(true);
            } catch (error) {
              if (!isFacebookTagRejection(error)) throw error;
              tagWarning = facebookTagWarning(error);
              data = await sendFeed(false);
            }
          } else {
            data = await sendFeed(true);
          }
          if (!data.id) {
            return {
              status: 'pending',
              error: {
                code: 'unknown_outcome',
                message: 'Facebook accepted the request but returned no post id; verify before retrying.',
              },
            };
          }
          const platformUrl = await resolveFacebookPostUrl({
            version,
            token: pageToken,
            proof,
            pageId,
            ref: data.id,
          });
          return {
            status: 'published',
            platformPostRef: data.id,
            platformUrl,
            ...(tagWarning ? { warning: tagWarning } : {}),
          };
        }

        if (imageMedia.length === 1) {
          const image = imageMedia[0]!;
          const singlePhotoTags = facebookPhotoTagsJson(photoTags, 0);
          const uploadSinglePhoto = async (includeTags: boolean) => {
            const form = new FormData();
            form.append(
              'source',
              new Blob([new Uint8Array(image.bytes!)], {
                type: (image.contentType ?? '').toLowerCase(),
              }),
              imageFileName(image, 0)
            );
            if (text) form.append('caption', text);
            form.append('published', 'true');
            if (includeTags && singlePhotoTags) form.append('tags', singlePhotoTags);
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
            return parseGraph<{ id?: string; post_id?: string }>(response);
          };
          let tagWarning: PublishResult['warning'];
          let data: { id?: string; post_id?: string };
          if (singlePhotoTags) {
            try {
              data = await uploadSinglePhoto(true);
            } catch (error) {
              if (!isFacebookTagRejection(error)) throw error;
              tagWarning = facebookTagWarning(error);
              data = await uploadSinglePhoto(false);
            }
          } else {
            data = await uploadSinglePhoto(true);
          }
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
          const platformUrl = await resolveFacebookPostUrl({
            version,
            token: pageToken,
            proof,
            pageId,
            ref,
          });
          return {
            status: 'published',
            platformPostRef: ref,
            platformUrl,
            ...(tagWarning ? { warning: tagWarning } : {}),
          };
        }

        // Multiple images: upload all unpublished photos first; publish nothing
        // if any upload fails. A tag-only rejection retries that photo without
        // tags, and the warning is carried onto the published carousel.
        const photoIds: string[] = [];
        let carouselWarning: PublishResult['warning'];
        for (let index = 0; index < imageMedia.length; index += 1) {
          const image = imageMedia[index]!;
          const pageTags = facebookPhotoTagsJson(photoTags, index);
          const uploadPhoto = async (includeTags: boolean) => {
            const form = new FormData();
            form.append(
              'source',
              new Blob([new Uint8Array(image.bytes!)], {
                type: (image.contentType ?? '').toLowerCase(),
              }),
              imageFileName(image, index)
            );
            form.append('published', 'false');
            if (includeTags && pageTags) form.append('tags', pageTags);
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
            return parseGraph<{ id?: string }>(upload);
          };
          let uploaded: { id?: string };
          if (pageTags) {
            try {
              uploaded = await uploadPhoto(true);
            } catch (error) {
              if (!isFacebookTagRejection(error)) throw error;
              carouselWarning = carouselWarning ?? facebookTagWarning(error);
              uploaded = await uploadPhoto(false);
            }
          } else {
            uploaded = await uploadPhoto(true);
          }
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

        const sendCarousel = async (includePlace: boolean) => {
          const feedForm = new URLSearchParams();
          if (text) feedForm.set('message', text);
          photoIds.forEach((photoId, index) => {
            feedForm.set(`attached_media[${index}]`, JSON.stringify({ media_fbid: photoId }));
          });
          if (includePlace && placeId) feedForm.set('place', placeId);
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
          return parseGraph<{ id?: string }>(response);
        };
        let data: { id?: string };
        if (placeId && peopleTags.length > 0) {
          try {
            data = await sendCarousel(true);
          } catch (error) {
            if (!isFacebookTagRejection(error)) throw error;
            carouselWarning = carouselWarning ?? facebookTagWarning(error);
            data = await sendCarousel(false);
          }
        } else {
          data = await sendCarousel(true);
        }
        if (!data.id) {
          return {
            status: 'pending',
            error: {
              code: 'unknown_outcome',
              message: 'Facebook accepted the multi-image post but returned no id; verify before retrying.',
            },
          };
        }
        const platformUrl = await resolveFacebookPostUrl({
          version,
          token: pageToken,
          proof,
          pageId,
          ref: data.id,
        });
        return {
          status: 'published',
          platformPostRef: data.id,
          platformUrl,
          ...(carouselWarning ? { warning: carouselWarning } : {}),
        };
      } catch (error) {
        return failureFromGraph(error, 'publishing the post');
      }
    },
  },

  inbox: {
    async listConversations() {
      // Messenger history is webhook-first; optional Page conversation backfill
      // is a later phase.
      return { items: [] };
    },

    async listMessages() {
      return { items: [] };
    },

    async lookupParticipant(_acct, cred, participantRef) {
      const ref = String(participantRef ?? '').trim();
      if (!ref) return null;
      const pageId = String(cred.accountRef ?? '').trim();
      if (!pageId || pageId.includes(':')) return null;
      const version =
        (process.env.FACEBOOK_GRAPH_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION;
      const appSecret =
        String(cred.extra?.facebookAppSecret ?? '').trim() ||
        process.env.FACEBOOK_APP_SECRET ||
        '';
      const proof = appSecret ? appSecretProof(cred.token, appSecret) : '';

      const read = async (fields: string) => {
        const response = await fetch(
          graphUrl(
            { version },
            encodeURIComponent(ref),
            { fields, ...(proof ? { appsecret_proof: proof } : {}) }
          ),
          {
            headers: { authorization: `Bearer ${cred.token}`, accept: 'application/json' },
            signal: AbortSignal.timeout(15_000),
            redirect: 'error',
          }
        );
        return parseGraph<{
          name?: string;
          first_name?: string;
          last_name?: string;
          profile_pic?: string;
        }>(response);
      };

      try {
        let data: { name?: string; first_name?: string; last_name?: string; profile_pic?: string };
        try {
          data = await read('name,first_name,last_name,profile_pic');
        } catch (error) {
          if (
            error instanceof GraphApiError &&
            (error.graphCode === 100 || error.httpStatus === 400)
          ) {
            data = await read('first_name,last_name,profile_pic');
          } else {
            throw error;
          }
        }
        const fullName =
          data.name?.trim() ||
          [data.first_name, data.last_name].filter(Boolean).join(' ').trim();
        return {
          ...(fullName ? { name: fullName } : {}),
          handle: ref,
          platformUserRef: ref,
          ...(data.profile_pic ? { avatarUrl: data.profile_pic } : {}),
        };
      } catch {
        return null;
      }
    },

    async send(_acct, cred, conv, msg) {
      const pageId = String(cred.accountRef ?? '').trim();
      if (!pageId || pageId.includes(':')) {
        throw new ValidationFailed('Select a Facebook Page before replying.');
      }
      const text = (msg.text ?? '').trim();
      if (!text) throw new ValidationFailed('Message text is required.');
      if ([...text].length > 2000) {
        throw new ValidationFailed('Facebook Messenger messages are limited to 2000 characters.');
      }
      const psid = String(conv.ref ?? '').trim();
      if (!psid) throw new ValidationFailed('Conversation is missing a Messenger recipient.');

      const version = (process.env.FACEBOOK_GRAPH_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION;
      const appSecret =
        String(cred.extra?.facebookAppSecret ?? '').trim() || process.env.FACEBOOK_APP_SECRET || '';
      const proof = appSecret ? appSecretProof(cred.token, appSecret) : '';
      const url = graphUrl(
        { version },
        `${encodeURIComponent(pageId)}/messages`,
        proof ? { appsecret_proof: proof } : undefined
      );

      let response: Response;
      try {
        response = await fetch(url.toString(), {
          method: 'POST',
          headers: {
            authorization: `Bearer ${cred.token}`,
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            recipient: { id: psid },
            messaging_type: 'RESPONSE',
            message: { text },
          }),
          signal: AbortSignal.timeout(20_000),
          redirect: 'error',
        });
      } catch (error) {
        throw new ProviderUnavailable(
          `No response from Facebook: ${(error as Error).message}. The message may have been sent.`
        );
      }

      try {
        const data = await parseGraph<{ message_id?: string; recipient_id?: string }>(response);
        if (!data.message_id) {
          throw new ProviderUnavailable('Facebook accepted the message but returned no message id.');
        }
        return { ref: String(data.message_id), status: 'sent' as const };
      } catch (error) {
        if (error instanceof GraphApiError) {
          if (error.graphCode === 190 || error.httpStatus === 401) {
            throw new AuthExpired('Facebook rejected the Page token. Reconnect the Page.');
          }
          if (error.graphCode === 10 || error.graphCode === 200 || error.httpStatus === 403) {
            throw new PlatformLimitation(`Facebook refused the reply: ${error.message}`);
          }
          if (error.httpStatus >= 500 || error.httpStatus === 429) {
            throw new ProviderUnavailable(`Facebook is unavailable: ${error.message}`);
          }
          throw new Error(`Facebook refused the reply: ${error.message}`);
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
      if (!envelope || envelope.object !== 'page' || !Array.isArray(envelope.entry)) return [];

      const events: NormalizedEvent[] = [];
      for (const entry of envelope.entry) {
        const pageId = entry?.id !== undefined && entry?.id !== null ? String(entry.id) : '';
        if (!pageId || !Array.isArray(entry.messaging)) continue;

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
            delivery?: { mids?: unknown[]; watermark?: unknown };
            read?: { watermark?: unknown };
            postback?: { title?: unknown; payload?: unknown };
          };
          const timestamp = Number(item.timestamp);
          const millis = Number.isFinite(timestamp) && timestamp > 0
            ? timestamp > 1_000_000_000_000
              ? timestamp
              : timestamp * 1000
            : Date.now();
          const occurredAt = new Date(millis).toISOString();
          const senderId = item.sender?.id !== undefined ? String(item.sender.id) : '';
          const recipientId = item.recipient?.id !== undefined ? String(item.recipient.id) : '';

          if (item.message) {
            const mid = item.message.mid !== undefined ? String(item.message.mid) : '';
            if (!mid) continue;
            const isEcho = Boolean(item.message.is_echo);
            const threadRef = isEcho ? recipientId : senderId;
            if (!threadRef) continue;
            const attachments = Array.isArray(item.message.attachments)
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
                  providerId:
                    typeof attachment.payload?.attachment_id === 'string'
                      ? attachment.payload.attachment_id
                      : undefined,
                }))
              : undefined;
            events.push({
              eventId: `fb:${pageId}:msg:${mid}`,
              platform: 'facebook',
              accountRef: pageId,
              kind: 'message.created',
              occurredAt,
              conversation: {
                ref: threadRef,
                participant: { platformUserRef: threadRef, handle: threadRef },
              },
              message: {
                ref: mid,
                direction: isEcho ? 'outbound' : 'inbound',
                text:
                  typeof item.message.text === 'string' ? item.message.text : undefined,
                status: isEcho ? 'sent' : 'received',
                messageType: attachments?.length ? 'attachment' : 'text',
                ...(attachments?.length ? { attachments } : {}),
              },
            });
            continue;
          }

          if (item.postback) {
            const ref = `fb:${pageId}:postback:${senderId}:${timestamp || millis}`;
            events.push({
              eventId: ref,
              platform: 'facebook',
              accountRef: pageId,
              kind: 'message.created',
              occurredAt,
              conversation: {
                ref: senderId,
                participant: { platformUserRef: senderId, handle: senderId },
              },
              message: {
                ref,
                direction: 'inbound',
                text:
                  typeof item.postback.title === 'string'
                    ? item.postback.title
                    : typeof item.postback.payload === 'string'
                      ? item.postback.payload
                      : 'Postback',
                status: 'received',
                messageType: 'postback',
              },
            });
            continue;
          }

          if (item.delivery && Array.isArray(item.delivery.mids)) {
            for (const rawMid of item.delivery.mids) {
              const mid = String(rawMid ?? '');
              if (!mid) continue;
              events.push({
                eventId: `fb:${pageId}:delivery:${mid}`,
                platform: 'facebook',
                accountRef: pageId,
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

  limits: { velocityPerHour: 10, dailyCap: 50 },
};
