import crypto from 'node:crypto';
import type {
  Account,
  AccountHealth,
  AdapterCapabilities,
  ConnectedAccount,
  ConnectCtx,
  Credential,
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
 * Threads connector — OAuth + publishing for one Threads profile.
 *
 * Publishing always uses the two-step container flow (create -> status check
 * -> publish -> permalink) so no request combines automatic and manual publish
 * paths. Container/post progress is persisted by the worker through the
 * optional `onProgress` hook so retries can resume or reconcile instead of
 * creating duplicates.
 */

const DEFAULT_GRAPH_ORIGIN = 'https://graph.threads.net';
const DEFAULT_AUTH_URL = 'https://www.threads.com/oauth/authorize';
const DEFAULT_VERSION = 'v1.0';
export const THREADS_DEFAULT_SCOPES = ['threads_basic', 'threads_content_publish'];
export const THREADS_REPLY_SCOPES = ['threads_read_replies'];

const MAX_TEXT_LENGTH = 500;
const MAX_MEDIA_ITEMS = 20;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const CONTAINER_TIMEOUT_MS = 180_000;
const POLL_INTERVAL_MS = 3_000;

interface ThreadsAppConfig {
  appId: string;
  appSecret: string;
  redirectUri: string;
  scopes: string[];
  graphOrigin: string;
  version: string;
  authUrl: string;
}

function appConfigFrom(app?: ConnectCtx['app']): ThreadsAppConfig {
  const appId = (app?.clientId ?? process.env.THREADS_APP_ID ?? '').trim();
  const appSecret = (app?.clientSecret ?? process.env.THREADS_APP_SECRET ?? '').trim();
  const appUrl = (process.env.APP_URL ?? '').replace(/\/+$/, '');
  const redirectUri = (
    app?.redirectUri ??
    process.env.THREADS_REDIRECT_URI ??
    (appUrl ? `${appUrl}/api/v1/connect/threads/callback` : '')
  ).trim();
  const scopeText = (app?.scopes ?? process.env.THREADS_SCOPES ?? THREADS_DEFAULT_SCOPES.join(',')).trim();
  const scopes = scopeText
    .split(/[\s,]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
  const graphOrigin = (process.env.THREADS_GRAPH_ORIGIN ?? DEFAULT_GRAPH_ORIGIN)
    .trim()
    .replace(/\/+$/, '');
  const version = (process.env.THREADS_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION;
  const authUrl = (process.env.THREADS_AUTH_URL ?? DEFAULT_AUTH_URL).trim();

  if (!appId || !appSecret || !redirectUri) {
    throw new ValidationFailed(
      'Threads app credentials are not set. Save the Threads App ID and App Secret in Channels → Threads, or configure THREADS_APP_ID/THREADS_APP_SECRET/THREADS_REDIRECT_URI.'
    );
  }
  return {
    appId,
    appSecret,
    redirectUri,
    scopes: scopes.length > 0 ? [...new Set(scopes)] : [...THREADS_DEFAULT_SCOPES],
    graphOrigin,
    version,
    authUrl,
  };
}

function graphUrl(config: Pick<ThreadsAppConfig, 'graphOrigin' | 'version'>, path: string, params?: Record<string, string>): URL {
  const cleanPath = path.replace(/^\/+/, '');
  if (!cleanPath || cleanPath.includes('..') || /^https?:/i.test(cleanPath)) {
    throw new ValidationFailed('Invalid Threads API path.');
  }
  const url = new URL(`${config.graphOrigin}/${config.version}/${cleanPath}`);
  if (params) {
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  }
  return url;
}

class ThreadsApiError extends Error {
  readonly httpStatus: number;
  readonly graphCode?: number;
  readonly subcode?: number;

  constructor(message: string, httpStatus: number, graphCode?: number, subcode?: number) {
    super(message);
    this.name = 'ThreadsApiError';
    this.httpStatus = httpStatus;
    this.graphCode = graphCode;
    this.subcode = subcode;
  }
}

interface ThreadsErrorPayload {
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
    type?: string;
  };
}

async function parseThreadsJson<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => null)) as (T & ThreadsErrorPayload) | null;
  if (!response.ok || payload?.error) {
    const error = payload?.error;
    const raw = error?.message ?? `Threads request failed (${response.status}).`;
    const message = raw
      .replace(/access_token=[^&\s]+/gi, 'access_token=[redacted]')
      .replace(/client_secret=[^&\s]+/gi, 'client_secret=[redacted]')
      .replace(/\bcode=[^&\s]+/gi, 'code=[redacted]')
      .slice(0, 300);
    throw new ThreadsApiError(message, response.status, error?.code, error?.error_subcode);
  }
  if (!payload) throw new ThreadsApiError('Threads returned an empty response.', response.status);
  return payload;
}

async function threadsFetch<T>(input: {
  config: Pick<ThreadsAppConfig, 'graphOrigin' | 'version'>;
  path: string;
  token?: string;
  method?: 'GET' | 'POST';
  query?: Record<string, string>;
  form?: Record<string, string>;
  headers?: Record<string, string>;
  timeoutMs?: number;
}): Promise<T> {
  const url = graphUrl(input.config, input.path, input.query);
  const method = input.method ?? 'GET';
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(input.headers ?? {}),
  };
  if (input.token) headers.authorization = `Bearer ${input.token}`;

  let body: string | undefined;
  if (input.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(input.form).toString();
  }

  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method,
      headers,
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(input.timeoutMs ?? 30_000),
      redirect: 'error',
    });
  } catch (error) {
    throw new ProviderUnavailable(`No response from Threads: ${(error as Error).message}`);
  }
  return parseThreadsJson<T>(response);
}

function failureFromThreads(error: unknown, action: string): PublishResult {
  if (error instanceof AuthExpired) {
    return {
      status: 'pending',
      error: { code: 'auth_expired', message: error.message },
    };
  }
  if (error instanceof ValidationFailed) {
    return {
      status: 'pending',
      error: { code: 'validation_failed', message: error.message },
    };
  }
  if (error instanceof PlatformLimitation) {
    return {
      status: 'pending',
      error: { code: 'platform_limitation', message: error.message },
    };
  }
  if (error instanceof ProviderUnavailable) {
    return {
      status: 'pending',
      error: {
        code: 'provider_unavailable',
        message: `Threads unavailable while ${action}: ${error.message}`,
      },
    };
  }
  if (error instanceof ThreadsApiError) {
    const code = error.graphCode;
    if (code === 190 || error.httpStatus === 401) {
      return {
        status: 'pending',
        error: { code: 'auth_expired', message: 'Threads rejected the token. Reconnect the Threads profile.' },
      };
    }
    if (code === 10 || code === 200 || error.httpStatus === 403) {
      return {
        status: 'pending',
        error: { code: 'platform_limitation', message: `Threads refused ${action}: ${error.message}` },
      };
    }
    if (code === 4 || code === 17 || code === 32 || code === 613 || error.httpStatus === 429 || error.httpStatus >= 500) {
      return {
        status: 'pending',
        error: {
          code: 'provider_unavailable',
          message: `Threads is temporarily unavailable while ${action}: ${error.message}`,
        },
      };
    }
    return {
      status: 'pending',
      error: { code: 'provider_rejected', message: `Threads refused ${action}: ${error.message}` },
    };
  }
  return {
    status: 'pending',
    error: {
      code: 'provider_unavailable',
      message: `No response from Threads while ${action}: ${(error as Error).message}. The post may exist — check before retrying.`,
    },
  };
}

function pollDelayMs(): number {
  const configured = Number(process.env.THREADS_POLL_MS ?? POLL_INTERVAL_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : POLL_INTERVAL_MS;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ThreadsMediaItem {
  kind: 'image' | 'video';
  url: string;
  altText?: string;
}

function classifyMedia(media: ResolvedMedia[]): ThreadsMediaItem[] {
  return media.map((item) => {
    const type = (item.contentType ?? '').toLowerCase();
    const filename = (item.filename ?? '').toLowerCase();
    const kind: 'image' | 'video' | null =
      type.startsWith('image/') || /\.(jpe?g|png)$/i.test(filename)
        ? 'image'
        : type.startsWith('video/') || /\.(mp4|mov)$/i.test(filename)
          ? 'video'
          : null;
    if (!kind) {
      throw new ValidationFailed('Threads accepts JPEG/PNG images or MP4/MOV video only (no PDFs or other documents).');
    }
    const normalizedType =
      type ||
      (kind === 'video'
        ? filename.endsWith('.mov')
          ? 'video/quicktime'
          : 'video/mp4'
        : filename.endsWith('.png')
          ? 'image/png'
          : 'image/jpeg');
    if (kind === 'image' && !['image/jpeg', 'image/jpg', 'image/png'].includes(normalizedType)) {
      throw new ValidationFailed('Threads images must be JPEG or PNG.');
    }
    if (kind === 'video' && !['video/mp4', 'video/quicktime'].includes(normalizedType)) {
      throw new ValidationFailed('Threads videos must be MP4 or MOV.');
    }
    if (item.bytes) {
      const max = kind === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
      if (item.bytes.length > max) {
        throw new PlatformLimitation(
          kind === 'video'
            ? 'Threads videos must be 50 MB or smaller for this POC.'
            : 'Threads images must be 8 MB or smaller.'
        );
      }
    }
    let parsed: URL;
    try {
      parsed = new URL(item.url);
    } catch {
      throw new ValidationFailed('Threads media needs a public HTTPS URL.');
    }
    if (parsed.protocol !== 'https:') {
      throw new ValidationFailed('Threads media needs a public HTTPS URL.');
    }
    return { kind, url: item.url };
  });
}

type ThreadsGraphConfig = Pick<ThreadsAppConfig, 'graphOrigin' | 'version'>;

function graphConfigFromCred(cred: Credential): ThreadsGraphConfig {
  const version = (cred.extra?.graphVersion ?? process.env.THREADS_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION;
  const graphOrigin = (process.env.THREADS_GRAPH_ORIGIN ?? DEFAULT_GRAPH_ORIGIN)
    .trim()
    .replace(/\/+$/, '');
  return { graphOrigin, version };
}

interface ThreadsContainerStatus {
  id?: string;
  status?: string;
  error_message?: string;
}

async function waitForContainer(input: {
  config: ThreadsGraphConfig;
  token: string;
  containerId: string;
}): Promise<'ready' | 'published'> {
  const deadline = Date.now() + CONTAINER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const container = await threadsFetch<ThreadsContainerStatus>({
      config: input.config,
      path: encodeURIComponent(input.containerId),
      token: input.token,
      query: { fields: 'status,error_message' },
      timeoutMs: 20_000,
    });
    const status = String(container.status ?? '').toUpperCase();
    if (status === 'FINISHED') return 'ready';
    if (status === 'PUBLISHED') return 'published';
    if (status === 'ERROR' || status === 'EXPIRED') {
      throw new PlatformLimitation(
        `Threads could not prepare the post${container.error_message ? `: ${container.error_message}` : ` (${status})`}.`
      );
    }
    await sleep(pollDelayMs());
  }
  throw new ProviderUnavailable('Threads media processing timed out before publishing.');
}

async function createContainer(input: {
  config: ThreadsGraphConfig;
  token: string;
  fields: Record<string, string>;
}): Promise<string> {
  const created = await threadsFetch<{ id?: string }>({
    config: input.config,
    path: 'me/threads',
    token: input.token,
    method: 'POST',
    form: input.fields,
  });
  if (!created.id) {
    throw new ProviderUnavailable('Threads did not return a container id.');
  }
  return String(created.id);
}

async function publishContainer(input: {
  config: ThreadsGraphConfig;
  token: string;
  containerId: string;
}): Promise<string> {
  const published = await threadsFetch<{ id?: string }>({
    config: input.config,
    path: 'me/threads_publish',
    token: input.token,
    method: 'POST',
    form: { creation_id: input.containerId },
  });
  if (!published.id) {
    throw new ProviderUnavailable('Threads did not return a published post id.');
  }
  return String(published.id);
}

async function fetchThreadsPostMeta(input: {
  config: ThreadsGraphConfig;
  token: string;
  postId: string;
}): Promise<{ id: string; permalink?: string; text?: string }> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const data = await threadsFetch<{ id?: string; permalink?: string; text?: string }>({
        config: input.config,
        path: encodeURIComponent(input.postId),
        token: input.token,
        query: { fields: 'id,text,permalink,timestamp' },
        timeoutMs: 20_000,
      });
      return { id: String(data.id ?? input.postId), permalink: data.permalink, text: data.text };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Threads permalink lookup failed.');
}

function fallbackThreadsUrl(username: string | undefined, postId: string): string {
  return username
    ? `https://www.threads.net/@${encodeURIComponent(username)}/post/${encodeURIComponent(postId)}`
    : `https://www.threads.net/`;
}

interface ThreadsProgressState {
  stage?: string;
  containerId?: string | null;
  childIds?: string[];
  providerPostId?: string | null;
  permalink?: string | null;
  lastError?: string | null;
}

async function notifyProgress(target: PostTarget, state: ThreadsProgressState): Promise<void> {
  if (!target.onProgress) return;
  try {
    await target.onProgress(state as Record<string, unknown>);
  } catch {
    // Progress persistence must never block a provider call; the worker logs failures.
  }
}

function savedState(target: PostTarget): ThreadsProgressState {
  const raw = target.options?.threadsState;
  if (raw && typeof raw === 'object') return raw as ThreadsProgressState;
  return {};
}

async function reconcilePublishingState(input: {
  config: ThreadsGraphConfig;
  token: string;
  containerId: string;
  text: string;
  username?: string;
}): Promise<{ postId: string; permalink?: string } | null> {
  const container = await threadsFetch<ThreadsContainerStatus>({
    config: input.config,
    path: encodeURIComponent(input.containerId),
    token: input.token,
    query: { fields: 'status,error_message' },
    timeoutMs: 20_000,
  });
  if (String(container.status ?? '').toUpperCase() !== 'PUBLISHED') return null;

  const recent = await threadsFetch<{ data?: Array<{ id?: string; text?: string; permalink?: string }> }>({
    config: input.config,
    path: 'me/threads',
    token: input.token,
    query: { fields: 'id,text,permalink,timestamp', limit: '10' },
    timeoutMs: 20_000,
  });
  const matches = (recent.data ?? []).filter((item) => String(item.text ?? '').trim() === input.text.trim());
  if (matches.length === 1 && matches[0]?.id) {
    return { postId: String(matches[0].id), permalink: matches[0].permalink };
  }
  return null;
}

async function executePublish(
  target: PostTarget,
  media: ResolvedMedia[],
  cred: Credential
): Promise<PublishResult> {
  const config = graphConfigFromCred(cred);
  const token = cred.token;
  const username = cred.extra?.threadsUsername;
  const text = (target.content ?? '').trim();
  if ([...text].length > MAX_TEXT_LENGTH) {
    return {
      status: 'pending',
      error: {
        code: 'platform_limitation',
        message: `Threads posts are limited to ${MAX_TEXT_LENGTH} characters.`,
      },
    };
  }
  if (media.length > MAX_MEDIA_ITEMS) {
    return {
      status: 'pending',
      error: {
        code: 'platform_limitation',
        message: `Threads allows up to ${MAX_MEDIA_ITEMS} media items per post.`,
      },
    };
  }

  let items: ThreadsMediaItem[];
  try {
    items = classifyMedia(media);
  } catch (error) {
    return failureFromThreads(error, 'validating the post');
  }
  if (items.filter((item) => item.kind === 'video').length > 1) {
    return {
      status: 'pending',
      error: {
        code: 'platform_limitation',
        message: 'Threads supports one video per post in Relay.',
      },
    };
  }
  if (items.length > 1 && items.some((item) => item.kind === 'video')) {
    return {
      status: 'pending',
      error: {
        code: 'platform_limitation',
        message: 'Threads carousels support images only in Relay; publish videos as a single-video post.',
      },
    };
  }
  if (items.length === 0 && !text) {
    return {
      status: 'pending',
      error: { code: 'validation_failed', message: 'Threads needs text or media to publish.' },
    };
  }

  const altTexts = Array.isArray(target.options?.altTexts)
    ? (target.options?.altTexts as unknown[]).map((value) => String(value ?? '').trim())
    : [];
  const replyToId = String(target.options?.replyToId ?? '').trim();
  const state = savedState(target);

  try {
    // A previous attempt already created the final post — read it back only.
    if (state.providerPostId) {
      const postId = String(state.providerPostId);
      let permalink = state.permalink ?? undefined;
      try {
        const meta = await fetchThreadsPostMeta({ config, token, postId });
        permalink = meta.permalink ?? permalink;
      } catch {
        // Keep the saved or fallback permalink; never re-publish to get a link.
      }
      const platformUrl = permalink ?? fallbackThreadsUrl(username, postId);
      await notifyProgress(target, { stage: 'published', providerPostId: postId, permalink: platformUrl });
      return { status: 'published', platformPostRef: postId, platformUrl };
    }

    // A previous attempt started publishing a container but the response was lost.
    if (state.stage === 'publishing' && state.containerId) {
      let reconciled: { postId: string; permalink?: string } | null = null;
      try {
        reconciled = await reconcilePublishingState({
          config,
          token,
          containerId: state.containerId,
          text,
          username,
        });
      } catch {
        reconciled = null;
      }
      if (reconciled) {
        const platformUrl = reconciled.permalink ?? fallbackThreadsUrl(username, reconciled.postId);
        await notifyProgress(target, {
          stage: 'published',
          providerPostId: reconciled.postId,
          permalink: platformUrl,
        });
        return { status: 'published', platformPostRef: reconciled.postId, platformUrl };
      }
      return {
        status: 'pending',
        error: {
          code: 'provider_unavailable',
          message:
            'Threads may have published this post before the response was lost. Check the Threads profile before retrying.',
        },
      };
    }

    let containerId = state.containerId ?? null;
    let childIds = state.childIds ?? [];

    if (!containerId) {
      if (items.length === 0) {
        containerId = await createContainer({
          config,
          token,
          fields: {
            media_type: 'TEXT',
            text,
            ...(replyToId ? { reply_to_id: replyToId } : {}),
          },
        });
      } else if (items.length === 1) {
        const item = items[0]!;
        containerId = await createContainer({
          config,
          token,
          fields: {
            media_type: item.kind === 'video' ? 'VIDEO' : 'IMAGE',
            [item.kind === 'video' ? 'video_url' : 'image_url']: item.url,
            ...(text ? { text } : {}),
            ...(altTexts[0] ? { alt_text: altTexts[0] } : {}),
            ...(replyToId ? { reply_to_id: replyToId } : {}),
          },
        });
      } else {
        // Carousel: create and wait for every child in order, then parent.
        if (childIds.length < items.length) {
          for (let index = childIds.length; index < items.length; index += 1) {
            const item = items[index]!;
            const childId = await createContainer({
              config,
              token,
              fields: {
                media_type: item.kind === 'video' ? 'VIDEO' : 'IMAGE',
                [item.kind === 'video' ? 'video_url' : 'image_url']: item.url,
                is_carousel_item: 'true',
                ...(altTexts[index] ? { alt_text: altTexts[index] } : {}),
              },
            });
            childIds = [...childIds, childId];
            await notifyProgress(target, { stage: 'creating_children', childIds });
          }
        }
        for (const childId of childIds) {
          await waitForContainer({ config, token, containerId: childId });
        }
        containerId = await createContainer({
          config,
          token,
          fields: {
            media_type: 'CAROUSEL',
            children: childIds.join(','),
            ...(text ? { text } : {}),
            ...(replyToId ? { reply_to_id: replyToId } : {}),
          },
        });
      }
      await notifyProgress(target, { stage: 'waiting_for_media', containerId, childIds });
    }

    const ready = await waitForContainer({ config, token, containerId });
    if (ready === 'published') {
      const reconciled = await reconcilePublishingState({
        config,
        token,
        containerId,
        text,
        username,
      });
      if (reconciled) {
        const platformUrl = reconciled.permalink ?? fallbackThreadsUrl(username, reconciled.postId);
        await notifyProgress(target, {
          stage: 'published',
          containerId,
          providerPostId: reconciled.postId,
          permalink: platformUrl,
        });
        return { status: 'published', platformPostRef: reconciled.postId, platformUrl };
      }
      return {
        status: 'pending',
        error: {
          code: 'provider_unavailable',
          message:
            'Threads reports this container as already published, but the post id could not be reconciled. Check the profile before retrying.',
        },
      };
    }

    await notifyProgress(target, { stage: 'publishing', containerId });
    const postId = await publishContainer({ config, token, containerId });
    await notifyProgress(target, { stage: 'published', containerId, providerPostId: postId });

    let permalink: string | undefined;
    try {
      const meta = await fetchThreadsPostMeta({ config, token, postId });
      permalink = meta.permalink;
    } catch {
      // The post exists; permalink read failures must not cause a re-publish.
    }
    const platformUrl = permalink ?? fallbackThreadsUrl(username, postId);
    await notifyProgress(target, { stage: 'published', providerPostId: postId, permalink: platformUrl });

    return { status: 'published', platformPostRef: postId, platformUrl };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Threads publish failed.';
    await notifyProgress(target, { lastError: message });
    return failureFromThreads(error, replyToId ? 'replying on Threads' : 'publishing to Threads');
  }
}

export interface ThreadsReplyItem {
  id: string;
  text?: string;
  username?: string;
  timestamp?: string;
  permalink?: string;
}

/** Fetch public replies for a Threads post, following cursor pagination. */
export async function fetchThreadsReplies(input: {
  token: string;
  postId: string;
  graphOrigin?: string;
  version?: string;
  maxPages?: number;
}): Promise<ThreadsReplyItem[]> {
  const config = {
    graphOrigin: (input.graphOrigin ?? process.env.THREADS_GRAPH_ORIGIN ?? DEFAULT_GRAPH_ORIGIN)
      .trim()
      .replace(/\/+$/, ''),
    version: (input.version ?? process.env.THREADS_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION,
  };
  const replies: ThreadsReplyItem[] = [];
  let after: string | undefined;
  const maxPages = Math.min(Math.max(input.maxPages ?? 5, 1), 20);
  for (let page = 0; page < maxPages; page += 1) {
    const query: Record<string, string> = {
      fields: 'id,text,username,timestamp,permalink',
      limit: '50',
    };
    if (after) query.after = after;
    const data = await threadsFetch<{
      data?: Array<{ id?: string; text?: string; username?: string; timestamp?: string; permalink?: string }>;
      paging?: { cursors?: { after?: string }; next?: string };
    }>({
      config,
      path: `${encodeURIComponent(input.postId)}/replies`,
      token: input.token,
      query,
      timeoutMs: 20_000,
    });
    for (const item of data.data ?? []) {
      if (!item.id) continue;
      replies.push({
        id: String(item.id),
        ...(item.text ? { text: item.text } : {}),
        ...(item.username ? { username: item.username } : {}),
        ...(item.timestamp ? { timestamp: item.timestamp } : {}),
        ...(item.permalink ? { permalink: item.permalink } : {}),
      });
    }
    after = data.paging?.cursors?.after;
    if (!after) break;
  }
  return replies;
}

/** Publish a public text reply to an existing Threads reply/post. */
export async function replyToThreads(input: {
  token: string;
  replyToId: string;
  text: string;
  username?: string;
  graphOrigin?: string;
  version?: string;
}): Promise<{ id: string; permalink: string | null }> {
  const config = {
    graphOrigin: (input.graphOrigin ?? process.env.THREADS_GRAPH_ORIGIN ?? DEFAULT_GRAPH_ORIGIN)
      .trim()
      .replace(/\/+$/, ''),
    version: (input.version ?? process.env.THREADS_API_VERSION ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION,
  };
  const text = input.text.trim();
  if (!text) throw new ValidationFailed('Write a reply first.');
  if ([...text].length > MAX_TEXT_LENGTH) {
    throw new ValidationFailed(`Threads replies are limited to ${MAX_TEXT_LENGTH} characters.`);
  }
  const containerId = await createContainer({
    config,
    token: input.token,
    fields: { media_type: 'TEXT', text, reply_to_id: input.replyToId },
  });
  await waitForContainer({ config, token: input.token, containerId });
  const postId = await publishContainer({ config, token: input.token, containerId });
  let permalink: string | null = null;
  try {
    const meta = await fetchThreadsPostMeta({ config, token: input.token, postId });
    permalink = meta.permalink ?? null;
  } catch {
    permalink = null;
  }
  return { id: postId, permalink };
}

export const threadsAdapter: PlatformAdapter = {
  key: 'threads',

  capabilities: {
    publish: true,
    inbox: false,
    analytics: false,
    media: { maxItems: MAX_MEDIA_ITEMS, images: true, video: true, maxBytes: MAX_IMAGE_BYTES },
    postTypes: ['text', 'image', 'video', 'carousel'],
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
        scope: config.scopes.join(','),
        state,
      });
      return {
        kind: 'redirect' as const,
        url: `${config.authUrl}?${params.toString()}`,
        state,
      };
    },

    async complete(ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const code = String((payload as { code?: string })?.code ?? '').trim();
      if (!code) throw new ValidationFailed('Threads returned no authorization code.');
      const config = appConfigFrom(ctx.app);

      const tokenResponse = await fetch(`${config.graphOrigin}/oauth/access_token`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: config.appId,
          client_secret: config.appSecret,
          grant_type: 'authorization_code',
          redirect_uri: config.redirectUri,
          code,
        }).toString(),
        signal: AbortSignal.timeout(20_000),
        redirect: 'error',
      }).catch((error) => {
        throw new ProviderUnavailable(`Threads token request failed: ${(error as Error).message}`);
      });
      const shortPayload = await parseThreadsJson<{
        access_token?: string;
        user_id?: string | number;
      }>(tokenResponse);
      const shortToken = shortPayload.access_token;
      if (!shortToken) throw new ValidationFailed('Threads returned no access token.');

      let longToken = shortToken;
      let expiresIn: number | undefined;
      try {
        const longUrl = new URL(`${config.graphOrigin}/access_token`);
        longUrl.searchParams.set('grant_type', 'th_exchange_token');
        longUrl.searchParams.set('client_secret', config.appSecret);
        longUrl.searchParams.set('access_token', shortToken);
        const longResponse = await fetch(longUrl.toString(), {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(20_000),
          redirect: 'error',
        });
        const longData = await parseThreadsJson<{ access_token?: string; expires_in?: number }>(longResponse);
        if (longData.access_token) {
          longToken = longData.access_token;
          expiresIn = longData.expires_in;
        }
      } catch (error) {
        throw new ValidationFailed(`Threads long-lived token exchange failed: ${(error as Error).message}`);
      }

      let profile: { id?: string | number; username?: string };
      try {
        profile = await threadsFetch<{ id?: string | number; username?: string }>({
          config,
          path: 'me',
          token: longToken,
          query: { fields: 'id,username' },
        });
      } catch (error) {
        throw new ValidationFailed(`Threads profile request failed: ${(error as Error).message}`);
      }
      const userId = String(profile.id ?? shortPayload.user_id ?? '').trim();
      if (!userId) throw new ValidationFailed('Threads did not return a profile id.');
      const username = (profile.username ?? '').trim();
      const resolvedExpiresIn = typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : 60 * 24 * 60 * 60;
      const extra: Record<string, string> = {
        threadsUserId: userId,
        threadsAppId: config.appId,
        graphVersion: config.version,
        ...(username ? { threadsUsername: username } : {}),
      };
      return {
        platformAccountRef: userId,
        displayName: username ? `@${username}` : 'Threads profile',
        credential: {
          token: longToken,
          refreshToken: longToken,
          accountRef: userId,
          expiresAt: new Date(Date.now() + resolvedExpiresIn * 1000).toISOString(),
          extra,
        },
      };
    },

    async refresh(_account: Account, cred: Credential): Promise<Credential> {
      const config = graphConfigFromCred(cred);
      const token = cred.refreshToken || cred.token;
      if (!token) throw new AuthExpired('Threads token is missing. Reconnect the Threads profile.');
      const url = new URL(`${config.graphOrigin}/refresh_access_token`);
      url.searchParams.set('grant_type', 'th_refresh_token');
      url.searchParams.set('access_token', token);
      let response: Response;
      try {
        response = await fetch(url.toString(), {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(20_000),
          redirect: 'error',
        });
      } catch (error) {
        throw new ProviderUnavailable(`Threads token refresh failed: ${(error as Error).message}`);
      }
      const data = await parseThreadsJson<{ access_token?: string; expires_in?: number }>(response);
      if (!data.access_token) throw new AuthExpired('Threads refused the token refresh. Reconnect the profile.');
      return {
        ...cred,
        token: data.access_token,
        refreshToken: data.access_token,
        expiresAt:
          typeof data.expires_in === 'number' && data.expires_in > 0
            ? new Date(Date.now() + data.expires_in * 1000).toISOString()
            : cred.expiresAt,
      };
    },

    async health(account: Account, cred: Credential): Promise<AccountHealth> {
      try {
        const config = graphConfigFromCred(cred);
        const profile = await threadsFetch<{ id?: string; username?: string }>({
          config,
          path: 'me',
          token: cred.token,
          query: { fields: 'id,username' },
        });
        const expected = String(account.platformAccountRef ?? cred.accountRef ?? '').trim();
        if (expected && profile.id && String(profile.id) !== expected) {
          return {
            tokenValid: true,
            canPost: false,
            canFetch: false,
            needsReconnect: true,
            issues: ['Threads token belongs to a different profile.'],
          };
        }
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
      // Local disconnect removes Relay's stored credential; Threads has no revoke endpoint in this flow.
    },
  },

  publish: {
    async validate(draft: PostDraft, _target: PostTarget): Promise<ValidationIssue[]> {
      const issues: ValidationIssue[] = [];
      if ([...(draft.content ?? '')].length > MAX_TEXT_LENGTH) {
        issues.push({
          field: 'content',
          message: `Threads posts are limited to ${MAX_TEXT_LENGTH} characters.`,
        });
      }
      return issues;
    },

    async execute(target: PostTarget, media: ResolvedMedia[], cred: Credential): Promise<PublishResult> {
      return executePublish(target, media, cred);
    },
  },

  webhook: {
    verify() {
      return false;
    },
    parse() {
      return [];
    },
  },

  limits: { velocityPerHour: 10, dailyCap: 50 },
};
