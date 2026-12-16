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
import { AuthExpired, ValidationFailed } from '../types';

/**
 * Blogger — Google's Blogspot publishing API v3.
 *
 * OAuth is a Google redirect with offline access; a connected account is
 * activated for one blog at a time (platformAccountRef = Blogger blog id).
 * Articles are HTML + title + labels; comments are read/moderated via polling
 * because Blogger has no standard comment webhook or reply-write API.
 */

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = process.env.BLOGGER_TOKEN_URL ?? 'https://oauth2.googleapis.com/token';
const API = (process.env.BLOGGER_API_BASE_URL ?? 'https://www.googleapis.com/blogger/v3').replace(
  /\/+$/,
  ''
);
const DEFAULT_SCOPE = 'https://www.googleapis.com/auth/blogger';
const TITLE_LIMIT = 200;
const LABEL_LIMIT = 20;
const LABEL_CHAR_LIMIT = 200;

interface BloggerAppConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string[];
}

function appConfigFrom(app?: ConnectCtx['app']): BloggerAppConfig {
  const clientId = app?.clientId ?? process.env.BLOGGER_CLIENT_ID ?? '';
  const clientSecret = app?.clientSecret ?? process.env.BLOGGER_CLIENT_SECRET ?? '';
  const redirectUri = app?.redirectUri ?? process.env.BLOGGER_REDIRECT_URI ?? '';
  const scopeText = app?.scopes ?? process.env.BLOGGER_SCOPES ?? DEFAULT_SCOPE;
  const scopes = scopeText.split(/\s+/).filter(Boolean);

  if (!clientId || !clientSecret || !redirectUri) {
    throw new ValidationFailed(
      'Blogger app credentials are not set. Add them in Channels → Blogger, or configure BLOGGER_CLIENT_ID/SECRET/REDIRECT_URI.'
    );
  }
  if (!scopes.includes(DEFAULT_SCOPE)) scopes.push(DEFAULT_SCOPE);
  return { clientId, clientSecret, redirectUri, scopes };
}

function authorizeUrl(state: string, config: BloggerAppConfig): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: config.scopes.join(' '),
    state,
    access_type: 'offline',
    prompt: 'consent',
  });
  return `${AUTH_URL}?${params.toString()}`;
}

interface GoogleTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

async function postToken(body: URLSearchParams, fallback: string): Promise<GoogleTokenResponse> {
  let response: Response;
  try {
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new ValidationFailed(`Google token request failed: ${(error as Error).message}`);
  }
  const data = (await response.json().catch(() => null)) as GoogleTokenResponse | null;
  if (!response.ok || !data?.access_token) {
    const reason = data?.error_description ?? data?.error ?? String(response.status);
    throw new ValidationFailed(`${fallback}: ${reason}`);
  }
  return data;
}

async function exchangeCode(code: string, config: BloggerAppConfig): Promise<GoogleTokenResponse> {
  const body = new URLSearchParams({
    code,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
    grant_type: 'authorization_code',
  });
  return postToken(body, 'Google refused the Blogger authorization');
}

async function refreshAccessToken(
  refreshToken: string,
  config: BloggerAppConfig
): Promise<GoogleTokenResponse> {
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  return postToken(body, 'Google refresh failed');
}

export interface BloggerBlog {
  id: string;
  name: string;
  url: string;
  published?: string;
}

async function bloggerGet<T>(token: string, path: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API}${path}`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new Error(`Blogger is unreachable: ${(error as Error).message}`);
  }
  if (response.status === 401) throw new AuthExpired('Blogger rejected the access token.');
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    throw new Error(`Blogger request failed (${response.status}). ${detail}`.trim());
  }
  return (await response.json()) as T;
}

/** List every blog this Google grant can access, following pagination. */
export async function listBloggerBlogs(
  credential: Pick<Credential, 'token'> | string
): Promise<BloggerBlog[]> {
  const token = typeof credential === 'string' ? credential : credential.token;
  const blogs: BloggerBlog[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < 20; page += 1) {
    const params = new URLSearchParams({ maxResults: '100' });
    if (pageToken) params.set('pageToken', pageToken);
    const data = await bloggerGet<{
      items?: Array<{ id?: string | number; name?: string; url?: string; published?: string }>;
      nextPageToken?: string;
    }>(token, `/users/self/blogs?${params.toString()}`);

    for (const item of data.items ?? []) {
      if (item.id === undefined || item.id === null) continue;
      const id = String(item.id);
      blogs.push({
        id,
        name: item.name?.trim() || `Blog ${id}`,
        url: item.url ?? '',
        published: item.published,
      });
    }
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }

  return blogs;
}

function normalizeLabels(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value.map((item) => String(item))
    : typeof value === 'string'
      ? value.split(/[,\n]/)
      : [];
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const entry of raw) {
    const label = entry.trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    labels.push(label);
  }
  return labels;
}

const ALLOWED_TAGS = new Set([
  'p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'b', 'em', 'i',
  'u', 's', 'blockquote', 'pre', 'code', 'a', 'img', 'figure', 'figcaption', 'hr', 'table',
  'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'span', 'div', 'sub', 'sup',
]);
const DROP_CONTENT_TAGS = [
  'script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'svg', 'math',
  'form', 'input', 'button', 'textarea', 'select', 'meta', 'link', 'base',
];

function safeHref(value: string): string {
  const v = value.trim();
  if (!v) return '';
  if (/^(javascript|data|vbscript):/i.test(v)) return '';
  if (/^(https?:\/\/|mailto:|tel:|\/|#)/i.test(v)) return v;
  return '';
}

function safeImageSrc(value: string): string {
  const v = value.trim();
  return /^https?:\/\//i.test(v) ? v : '';
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function sanitizeAttrs(tag: string, rawAttrs: string): string {
  const attrs: string[] = [];
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(rawAttrs))) {
    const name = match[1]!.toLowerCase();
    const value = match[3] ?? match[4] ?? match[5] ?? '';
    if (name.startsWith('on')) continue;

    if (tag === 'a' && name === 'href') {
      const href = safeHref(value);
      if (href) attrs.push(`href="${escapeAttr(href)}"`);
    } else if (tag === 'a' && name === 'title') {
      attrs.push(`title="${escapeAttr(value)}"`);
    } else if (tag === 'a' && name === 'target' && value === '_blank') {
      attrs.push('target="_blank"');
    } else if (tag === 'img' && name === 'src') {
      const src = safeImageSrc(value);
      if (src) attrs.push(`src="${escapeAttr(src)}"`);
    } else if (tag === 'img' && (name === 'alt' || name === 'title')) {
      attrs.push(`${name}="${escapeAttr(value)}"`);
    } else if (
      (tag === 'img' || tag === 'td' || tag === 'th') &&
      (name === 'width' || name === 'height' || name === 'colspan' || name === 'rowspan') &&
      /^\d{1,4}$/.test(value.trim())
    ) {
      attrs.push(`${name}="${value.trim()}"`);
    } else if (tag === 'ol' && name === 'start' && /^\d{1,6}$/.test(value.trim())) {
      attrs.push(`start="${value.trim()}"`);
    }
  }
  if (tag === 'a' && attrs.some((attr) => attr.startsWith('target='))) {
    attrs.push('rel="noopener noreferrer nofollow"');
  }
  return attrs.join(' ');
}

/**
 * Allowlist HTML sanitizer for Blogger content. Scripts, event handlers,
 * dangerous URL schemes and embedded documents are removed; unknown tags are
 * dropped while keeping their text content.
 */
export function sanitizeBloggerHtml(input: string): string {
  let html = String(input ?? '');
  html = html.replace(/<!--[\s\S]*?-->/g, '');
  const dropAlt = DROP_CONTENT_TAGS.join('|');

  let previous = '';
  while (previous !== html) {
    previous = html;
    html = html.replace(
      new RegExp(`<(${dropAlt})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`, 'gi'),
      ''
    );
  }
  html = html.replace(new RegExp(`<\\/?(${dropAlt})\\b[^>]*>`, 'gi'), '');
  html = html.replace(/<\s*\/?\s*([a-zA-Z][a-zA-Z0-9:-]*)([^<>]*?)>/g, (match, rawTag: string, rawAttrs: string) => {
    const tag = rawTag.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) return '';
    if (/^<\s*\//.test(match)) return `</${tag}>`;
    const attrs = sanitizeAttrs(tag, rawAttrs ?? '');
    const selfClosing = tag === 'br' || tag === 'hr' || tag === 'img';
    return `<${tag}${attrs ? ` ${attrs}` : ''}${selfClosing ? ' /' : ''}>`;
  });
  return html.trim();
}

export const bloggerAdapter: PlatformAdapter = {
  key: 'blogger',

  capabilities: {
    publish: true,
    inbox: false,
    analytics: false,
    media: { maxItems: 0, images: false, video: false, maxBytes: 0 },
    postTypes: ['text'],
    features: {
      typing: false,
      readReceipts: false,
      edit: true,
      delete: true,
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
      return {
        kind: 'redirect' as const,
        url: authorizeUrl(state, config),
        state,
      };
    },

    async complete(ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const code = String((payload as { code?: string })?.code ?? '').trim();
      if (!code) throw new ValidationFailed('Google returned no authorization code.');

      const config = appConfigFrom(ctx.app);
      const token = await exchangeCode(code, config);
      if (!token.access_token) throw new ValidationFailed('Google returned no access token.');
      if (!token.refresh_token) {
        throw new ValidationFailed(
          'Google did not return a refresh token. Reconnect and grant offline access.'
        );
      }

      const grantedScope = token.scope ?? config.scopes.join(' ');
      if (!grantedScope.includes('blogger')) {
        throw new ValidationFailed(
          'Google did not grant Blogger permission. Reconnect and approve the Blogger scope.'
        );
      }

      const user = await bloggerGet<{ id?: string; displayName?: string; url?: string }>(
        token.access_token,
        '/users/self'
      );
      if (!user.id) throw new ValidationFailed('Blogger did not return the Google user id.');
      const googleUserId = String(user.id);
      const pendingRef = `google:${googleUserId}:unselected`;
      const displayName = user.displayName?.trim() || 'Blogger';

      return {
        platformAccountRef: pendingRef,
        displayName,
        credential: {
          token: token.access_token,
          refreshToken: token.refresh_token,
          accountRef: pendingRef,
          expiresAt: new Date(Date.now() + (token.expires_in ?? 3600) * 1000).toISOString(),
          extra: {
            googleUserId,
            scope: grantedScope,
            ...(user.displayName ? { googleDisplayName: user.displayName } : {}),
          },
        },
      };
    },

    async refresh(_account: Account, cred: Credential, app?: ConnectCtx['app']): Promise<Credential> {
      if (!cred.refreshToken) {
        throw new AuthExpired('No Google refresh token. Reconnect the Blogger account.');
      }
      const token = await refreshAccessToken(cred.refreshToken, appConfigFrom(app));
      return {
        ...cred,
        token: token.access_token!,
        refreshToken: token.refresh_token ?? cred.refreshToken,
        expiresAt: new Date(Date.now() + (token.expires_in ?? 3600) * 1000).toISOString(),
        extra: {
          ...cred.extra,
          ...(token.scope ? { scope: token.scope } : {}),
          tokenType: token.token_type ?? cred.extra?.tokenType ?? 'Bearer',
        },
      };
    },

    async health(_account: Account, cred: Credential): Promise<AccountHealth> {
      try {
        await bloggerGet<{ id?: string }>(cred.token, '/users/self');
        const scope = String(cred.extra?.scope ?? '');
        const canPublish = scope ? scope.includes('blogger') : true;
        const issues: string[] = [];
        if (!canPublish) issues.push('Reconnect and grant the Blogger scope.');
        if (!cred.refreshToken) issues.push('No refresh token; reconnect before background jobs.');
        return {
          tokenValid: true,
          canPost: canPublish,
          canFetch: true,
          needsReconnect: false,
          issues,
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
      // Local disconnect removes Relay's stored tokens. Google grant revocation
      // is left to the operator because the grant may cover other Google apps.
    },
  },

  publish: {
    async validate(draft: PostDraft, target: PostTarget): Promise<ValidationIssue[]> {
      const issues: ValidationIssue[] = [];
      const title = String(target.options?.title ?? '').trim();
      const content = String(draft.content ?? '').trim();
      const labels = normalizeLabels(target.options?.labels);

      if (!title) issues.push({ field: 'title', message: 'Blogger needs a title.' });
      else if (title.length > TITLE_LIMIT) {
        issues.push({ field: 'title', message: `Blogger titles are limited to ${TITLE_LIMIT} characters.` });
      }
      if (!content) issues.push({ field: 'content', message: 'Blogger needs article content.' });
      if (labels.length > LABEL_LIMIT) {
        issues.push({ field: 'labels', message: `Blogger allows up to ${LABEL_LIMIT} labels.` });
      }
      if (labels.some((label) => label.length > LABEL_CHAR_LIMIT)) {
        issues.push({ field: 'labels', message: `Each label is limited to ${LABEL_CHAR_LIMIT} characters.` });
      }
      return issues;
    },

    async execute(
      target: PostTarget,
      _media: ResolvedMedia[],
      cred: Credential
    ): Promise<PublishResult> {
      const title = String(target.options?.title ?? '').trim();
      const content = sanitizeBloggerHtml(target.content ?? '');
      const labels = normalizeLabels(target.options?.labels);
      const isDraft = Boolean(target.options?.isDraft);

      if (!title) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'Blogger needs a title.' },
        };
      }
      if (title.length > TITLE_LIMIT) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: `Blogger titles are limited to ${TITLE_LIMIT} characters.`,
          },
        };
      }
      if (!content) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'Blogger needs article content.' },
        };
      }
      if (labels.length > LABEL_LIMIT) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: `Blogger allows up to ${LABEL_LIMIT} labels.` },
        };
      }

      const blogId = String(cred.accountRef ?? '').trim();
      if (!blogId || blogId === 'unselected' || blogId.startsWith('google:')) {
        return {
          status: 'pending',
          error: {
            code: 'not_connected',
            message: 'Select a Blogger blog in Channels → Blogger before publishing.',
          },
        };
      }

      let response: Response;
      try {
        response = await fetch(
          `${API}/blogs/${encodeURIComponent(blogId)}/posts?isDraft=${isDraft ? 'true' : 'false'}`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${cred.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              title,
              content,
              ...(labels.length ? { labels } : {}),
            }),
            redirect: 'error',
            signal: AbortSignal.timeout(20_000),
          }
        );
      } catch (error) {
        return {
          status: 'pending',
          error: {
            code: 'provider_unavailable',
            message: `No response from Blogger: ${(error as Error).message}. The article may exist — check Blogger before retrying.`,
          },
        };
      }

      if (response.status === 401) {
        return {
          status: 'pending',
          error: { code: 'auth_expired', message: 'Blogger rejected the token. Reconnect the account.' },
        };
      }
      if (response.status === 403) {
        const detail = (await response.text().catch(() => '')).slice(0, 300);
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message: `Blogger refused the request (403). ${detail}`.trim(),
          },
        };
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 300);
        return {
          status: 'pending',
          error: {
            code: response.status === 429 ? 'provider_unavailable' : 'provider_rejected',
            message: `Blogger refused the article (${response.status}). ${detail}`.trim(),
          },
        };
      }

      const created = (await response.json().catch(() => null)) as
        | { id?: string | number; url?: string }
        | null;
      if (!created?.id) {
        return {
          status: 'pending',
          error: {
            code: 'unknown_outcome',
            message: 'Blogger accepted the request but returned no post id; verify before retrying.',
          },
        };
      }

      return {
        status: 'published',
        platformPostRef: String(created.id),
        platformUrl: typeof created.url === 'string' && created.url ? created.url : undefined,
      };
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
