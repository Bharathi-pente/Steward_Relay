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
  type PostDraft,
  type PostTarget,
  type PublishResult,
  type ResolvedMedia,
  type ValidationIssue,
} from '../types';

/**
 * YouTube Data API v3.
 *
 * Relay owns the Google OAuth application; each customer authorizes their own
 * channel. Publishing uploads a video through a resumable session, then the
 * worker polls `videos.list` for the asynchronous processing state.
 */

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = process.env.YOUTUBE_TOKEN_URL ?? 'https://oauth2.googleapis.com/token';
const API_BASE = process.env.YOUTUBE_API_BASE_URL ?? 'https://www.googleapis.com/youtube/v3';
const UPLOAD_BASE =
  process.env.YOUTUBE_UPLOAD_BASE_URL ?? 'https://www.googleapis.com/upload/youtube/v3';
const HTTP_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 90_000;
const CHUNK_BYTES = Math.max(
  256 * 1024,
  Number(process.env.YOUTUBE_UPLOAD_CHUNK_BYTES ?? 8 * 1024 * 1024)
);
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const TITLE_LIMIT = 100;
const DESCRIPTION_LIMIT = 5000;
const TAG_CHAR_LIMIT = 500;
const PRIVACY = new Set(['private', 'unlisted', 'public']);
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const DEFAULT_SCOPES = [
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.force-ssl',
];

export function normalizeYouTubeTags(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[,\n]/)
      : [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const entry of raw) {
    const tag = String(entry).trim().replace(/^#+/, '').trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

export function youtubeTagsLength(tags: string[]): number {
  return tags.reduce((sum, tag) => sum + tag.length, 0);
}

function hasPlaylistScope(scope: string): boolean {
  if (!scope) return true;
  const scopes = new Set(scope.split(/\s+/).filter(Boolean));
  return (
    scopes.has('https://www.googleapis.com/auth/youtube') ||
    scopes.has('https://www.googleapis.com/auth/youtube.force-ssl') ||
    scopes.has('https://www.googleapis.com/auth/youtubepartner')
  );
}

interface PlaylistRequest {
  mode: 'none' | 'new' | 'existing';
  playlistId?: string;
  title?: string;
  privacyStatus?: string;
}

function playlistRequest(options: Record<string, unknown> | undefined): PlaylistRequest {
  const rawMode = String(options?.playlistMode ?? 'none');
  const mode = rawMode === 'new' || rawMode === 'existing' ? rawMode : 'none';
  return {
    mode,
    playlistId: String(options?.playlistId ?? '').trim() || undefined,
    title: String(options?.playlistTitle ?? '').trim() || undefined,
    privacyStatus: String(options?.playlistPrivacyStatus ?? 'private'),
  };
}

async function youtubeApi<T>(
  token: string,
  method: string,
  path: string,
  body?: unknown
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (error) {
    throw new ProviderUnavailable(`YouTube is unreachable: ${(error as Error).message}`);
  }
  const payload = (await response.json().catch(() => ({}))) as T & {
    error?: { message?: string; code?: number };
  };
  if (response.status === 401) {
    throw new AuthExpired('YouTube rejected the access token. Reconnect the channel.');
  }
  if (response.status === 403) {
    throw new PlatformLimitation(
      `YouTube refused the playlist operation: ${payload.error?.message ?? 'permission denied'}. Reconnect and grant the playlist scope.`
    );
  }
  if (!response.ok || payload.error) {
    throw new ProviderUnavailable(
      `YouTube playlist request failed (${response.status}): ${payload.error?.message ?? 'unknown error'}`
    );
  }
  return payload as T;
}

async function createYoutubePlaylist(
  token: string,
  title: string,
  privacyStatus: string
): Promise<string> {
  const created = await youtubeApi<{ id?: string }>(
    token,
    'POST',
    '/playlists?part=snippet,status',
    {
      snippet: { title },
      status: { privacyStatus },
    }
  );
  if (!created.id) {
    throw new ProviderUnavailable('YouTube created the playlist but returned no id.');
  }
  return created.id;
}

async function insertYoutubePlaylistItem(
  token: string,
  playlistId: string,
  videoId: string
): Promise<void> {
  await youtubeApi<{ id?: string }>(token, 'POST', '/playlistItems?part=snippet', {
    snippet: {
      playlistId,
      resourceId: { kind: 'youtube#video', videoId },
    },
  });
}

async function setYoutubeThumbnail(
  token: string,
  videoId: string,
  bytes: Buffer,
  contentType: string
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(
      `${UPLOAD_BASE}/thumbnails/set?videoId=${encodeURIComponent(videoId)}&uploadType=media`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': contentType,
        },
        body: new Uint8Array(bytes),
        redirect: 'error',
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      }
    );
  } catch (error) {
    throw new ProviderUnavailable(`YouTube thumbnail upload failed: ${(error as Error).message}`);
  }
  if (response.status === 401) {
    throw new AuthExpired('YouTube rejected the access token for the thumbnail upload.');
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 240);
    throw new PlatformLimitation(`YouTube refused the thumbnail (${response.status}). ${detail}`.trim());
  }
}

function normalizeLocalizations(
  value: unknown
): Record<string, { title: string; description: string }> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, { title: string; description: string }> = {};
  for (const [language, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(language)) continue;
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as { title?: unknown; description?: unknown };
    const title = String(record.title ?? '').trim().slice(0, TITLE_LIMIT);
    const description = String(record.description ?? '').trim().slice(0, DESCRIPTION_LIMIT);
    if (title || description) out[language] = { title, description };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

interface YoutubeApp {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string[];
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

interface YoutubeChannel {
  id: string;
  snippet?: { title?: string; customUrl?: string; description?: string };
  statistics?: { subscriberCount?: string; videoCount?: string; viewCount?: string };
}

function appConfig(app?: ConnectCtx['app']): YoutubeApp {
  const clientId = app?.clientId ?? process.env.YOUTUBE_CLIENT_ID ?? '';
  const clientSecret = app?.clientSecret ?? process.env.YOUTUBE_CLIENT_SECRET ?? '';
  const redirectUri = app?.redirectUri ?? process.env.YOUTUBE_REDIRECT_URI ?? '';
  const scopes = (app?.scopes ?? process.env.YOUTUBE_SCOPES ?? DEFAULT_SCOPES.join(' '))
    .split(/\s+/)
    .filter(Boolean);

  if (!clientId || !clientSecret || !redirectUri) {
    throw new ValidationFailed(
      'YouTube OAuth is not configured. Add the Google client id, secret and redirect URI in Channels → YouTube.'
    );
  }

  return { clientId, clientSecret, redirectUri, scopes };
}

function authorizeUrl(state: string, config: YoutubeApp): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: config.scopes.join(' '),
    state,
    access_type: 'offline',
    include_granted_scopes: 'true',
    prompt: 'consent',
  });
  return `${AUTH_URL}?${params.toString()}`;
}

async function exchangeCode(code: string, config: YoutubeApp): Promise<TokenResponse> {
  let response: Response;
  try {
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.redirectUri,
        grant_type: 'authorization_code',
      }).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (error) {
    throw new ProviderUnavailable(`Google is unreachable: ${(error as Error).message}`);
  }

  const payload = (await response.json().catch(() => ({}))) as TokenResponse;

  if (!response.ok) {
    const detail = payload.error_description ?? payload.error ?? '';
    if (response.status === 400 && payload.error === 'invalid_grant') {
      throw new AuthExpired(detail || 'Google rejected the authorization code.');
    }
    if (response.status === 401) {
      throw new AuthExpired(detail || 'Google rejected the client credentials.');
    }
    if (response.status === 429 || response.status >= 500) {
      throw new ProviderUnavailable(detail || `Google refused the token request (${response.status}).`);
    }
    throw new ValidationFailed(detail || `Google refused the token request (${response.status}).`);
  }

  if (!payload.access_token || !payload.expires_in) {
    throw new AuthExpired('Google did not return a usable access token.');
  }

  return payload;
}

async function fetchChannel(accessToken: string): Promise<YoutubeChannel> {
  let response: Response;
  try {
    response = await fetch(
      `${API_BASE}/channels?part=snippet,statistics,contentDetails&mine=true`,
      {
        headers: { authorization: `Bearer ${accessToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      }
    );
  } catch (error) {
    throw new ProviderUnavailable(`YouTube is unreachable: ${(error as Error).message}`);
  }

  if (response.status === 401) {
    throw new AuthExpired('YouTube rejected the access token. Reconnect the channel.');
  }
  if (response.status === 403) {
    throw new PlatformLimitation('This Google account cannot read a YouTube channel.');
  }
  if (!response.ok) {
    throw new ProviderUnavailable(`YouTube rejected the channel request (${response.status}).`);
  }

  const payload = (await response.json().catch(() => ({}))) as { items?: YoutubeChannel[] };
  const channel = payload.items?.[0];
  if (!channel?.id) {
    throw new ValidationFailed(
      'This Google account has no YouTube channel. Create or select a channel, then reconnect.'
    );
  }

  return channel;
}

async function refreshAccessToken(
  refreshToken: string,
  config: YoutubeApp
): Promise<TokenResponse> {
  let response: Response;
  try {
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (error) {
    throw new ProviderUnavailable(`Google is unreachable: ${(error as Error).message}`);
  }

  const payload = (await response.json().catch(() => ({}))) as TokenResponse;

  if (!response.ok) {
    const detail = payload.error_description ?? payload.error ?? '';
    if (response.status === 400 || response.status === 401) {
      throw new AuthExpired(detail || 'The Google refresh token is no longer valid.');
    }
    if (response.status === 429 || response.status >= 500) {
      throw new ProviderUnavailable(detail || `Google refused the refresh (${response.status}).`);
    }
    throw new ValidationFailed(detail || `Google refused the refresh (${response.status}).`);
  }

  if (!payload.access_token || !payload.expires_in) {
    throw new AuthExpired('Google did not return a usable access token.');
  }

  return payload;
}

export const youtubeAdapter: PlatformAdapter = {
  key: 'youtube',

  capabilities: {
    publish: true,
    inbox: false,
    analytics: false,
    media: { maxItems: 1, images: false, video: true, maxBytes: 50 * 1024 * 1024 },
    postTypes: ['video'],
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
      const config = appConfig(ctx.app);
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

      const config = appConfig(ctx.app);
      const token = await exchangeCode(code, config);
      const channel = await fetchChannel(token.access_token!);

      if (!token.refresh_token) {
        throw new ValidationFailed(
          'Google did not return a refresh token. Reconnect and grant offline access.'
        );
      }

      const title = channel.snippet?.title?.trim() || `YouTube channel ${channel.id}`;
      const handle = channel.snippet?.customUrl?.replace(/^@/, '') ?? channel.id;
      const grantedScope = token.scope ?? config.scopes.join(' ');

      if (!grantedScope.includes('youtube.upload')) {
        throw new ValidationFailed(
          'Google did not grant video-upload permission. Reconnect and approve the YouTube upload scope.'
        );
      }

      return {
        platformAccountRef: channel.id,
        displayName: title,
        credential: {
          token: token.access_token!,
          refreshToken: token.refresh_token,
          accountRef: channel.id,
          expiresAt: new Date(Date.now() + token.expires_in! * 1000).toISOString(),
          extra: {
            channelId: channel.id,
            channelTitle: title,
            handle,
            customUrl: channel.snippet?.customUrl ?? '',
            scope: grantedScope,
            tokenType: token.token_type ?? 'Bearer',
          },
        },
      };
    },

    async refresh(
      _account: Account,
      cred: Credential,
      app?: ConnectCtx['app']
    ): Promise<Credential> {
      if (!cred.refreshToken) {
        throw new AuthExpired('No Google refresh token. Reconnect the YouTube channel.');
      }

      const token = await refreshAccessToken(cred.refreshToken, appConfig(app));

      return {
        ...cred,
        token: token.access_token!,
        refreshToken: token.refresh_token ?? cred.refreshToken,
        expiresAt: new Date(Date.now() + token.expires_in! * 1000).toISOString(),
        extra: {
          ...cred.extra,
          ...(token.scope ? { scope: token.scope } : {}),
          tokenType: token.token_type ?? cred.extra?.tokenType ?? 'Bearer',
        },
      };
    },

    async health(_account: Account, cred: Credential): Promise<AccountHealth> {
      try {
        await fetchChannel(cred.token);
        const scope = String(cred.extra?.scope ?? '');
        const canUpload = scope ? scope.includes('youtube.upload') : true;
        const issues: string[] = [];
        if (!canUpload) issues.push('Reconnect and grant the YouTube upload scope.');
        if (scope && !hasPlaylistScope(scope)) {
          issues.push('Reconnect and grant the playlist scope (youtube.force-ssl) to create or add playlists.');
        }
        if (!cred.refreshToken) issues.push('No refresh token; reconnect before background uploads.');

        return {
          tokenValid: true,
          canPost: canUpload,
          canFetch: false,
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
      // Local disconnect removes Relay's tokens. Google revocation is left to
      // the operator because one grant can cover several channels.
    },
  },

  publish: {
    async validate(draft: PostDraft, target: PostTarget): Promise<ValidationIssue[]> {
      const issues: ValidationIssue[] = [];
      const title = String(target.options?.title ?? '').trim();
      const description = draft.content ?? '';
      const privacy = String(target.options?.privacyStatus ?? 'private');

      if (!title) issues.push({ field: 'title', message: 'YouTube needs a title.' });
      else if (title.length > TITLE_LIMIT) {
        issues.push({ field: 'title', message: `YouTube titles are limited to ${TITLE_LIMIT} characters.` });
      }
      if (description.length > DESCRIPTION_LIMIT) {
        issues.push({
          field: 'content',
          message: `YouTube descriptions are limited to ${DESCRIPTION_LIMIT} characters.`,
        });
      }
      if (!PRIVACY.has(privacy)) {
        issues.push({ field: 'privacyStatus', message: 'Privacy must be private, unlisted or public.' });
      }
      if (!/^\d+$/.test(String(target.options?.categoryId ?? '28'))) {
        issues.push({ field: 'categoryId', message: 'YouTube category must be a numeric id.' });
      }
      if (youtubeTagsLength(normalizeYouTubeTags(target.options?.tags)) > TAG_CHAR_LIMIT) {
        issues.push({
          field: 'tags',
          message: `YouTube tags are limited to ${TAG_CHAR_LIMIT} characters in total.`,
        });
      }
      const playlist = playlistRequest(target.options);
      if (playlist.mode === 'new' && !playlist.title) {
        issues.push({ field: 'playlistTitle', message: 'A new playlist needs a title.' });
      }
      if (playlist.title && playlist.title.length > 150) {
        issues.push({ field: 'playlistTitle', message: 'Playlist titles are limited to 150 characters.' });
      }
      if (playlist.mode === 'new' && !PRIVACY.has(playlist.privacyStatus ?? 'private')) {
        issues.push({ field: 'playlistPrivacyStatus', message: 'Playlist privacy must be private, unlisted or public.' });
      }
      if (
        playlist.mode === 'existing' &&
        (!playlist.playlistId || !PLAYLIST_ID_RE.test(playlist.playlistId))
      ) {
        issues.push({ field: 'playlistId', message: 'Enter a valid YouTube playlist ID.' });
      }
      if (!['youtube', 'creativeCommon'].includes(String(target.options?.license ?? 'youtube'))) {
        issues.push({ field: 'license', message: 'License must be youtube or creativeCommon.' });
      }
      const publishAt = String(target.options?.publishAt ?? '').trim();
      if (publishAt) {
        if (Number.isNaN(new Date(publishAt).getTime())) {
          issues.push({ field: 'publishAt', message: 'Enter a valid scheduled publish time.' });
        } else if (privacy !== 'private') {
          issues.push({
            field: 'privacyStatus',
            message: 'Scheduled videos must use private privacy until the publish time.',
          });
        }
      }
      const defaultLanguage = String(target.options?.defaultLanguage ?? '').trim();
      const localizations = normalizeLocalizations(target.options?.localizations);
      if (localizations && !defaultLanguage) {
        issues.push({
          field: 'defaultLanguage',
          message: 'Set a default language when adding localized metadata.',
        });
      }
      return issues;
    },

    async execute(
      target: PostTarget,
      media: ResolvedMedia[],
      cred: Credential
    ): Promise<PublishResult> {
      const title = String(target.options?.title ?? '').trim();
      const description = target.content?.trim() ?? '';
      const privacyStatus = String(target.options?.privacyStatus ?? 'private');
      const categoryId = String(target.options?.categoryId ?? '28');
      const madeForKids = Boolean(target.options?.selfDeclaredMadeForKids);
      const tags = normalizeYouTubeTags(target.options?.tags);
      const playlist = playlistRequest(target.options);
      const paidPromotion = Boolean(target.options?.paidPromotion);
      const containsSyntheticMedia = Boolean(target.options?.containsSyntheticMedia);
      const license = String(target.options?.license ?? 'youtube');
      const embeddable =
        target.options?.embeddable === undefined ? true : Boolean(target.options.embeddable);
      const publicStatsViewable =
        target.options?.publicStatsViewable === undefined
          ? true
          : Boolean(target.options.publicStatsViewable);
      const defaultLanguage = String(target.options?.defaultLanguage ?? '').trim();
      const defaultAudioLanguage = String(target.options?.defaultAudioLanguage ?? '').trim();
      const localizations = normalizeLocalizations(target.options?.localizations);
      const rawPublishAt = String(target.options?.publishAt ?? '').trim();
      const thumbnail = (media ?? []).find(
        (item) =>
          Boolean(item.bytes && item.bytes.length > 0) &&
          (item.contentType ?? '').toLowerCase().startsWith('image/')
      );
      const video = (media ?? []).find(
        (item) =>
          Boolean(item.bytes && item.bytes.length > 0) &&
          (item.contentType ?? '').toLowerCase().startsWith('video/')
      );
      const bytes = video?.bytes;

      if (!title) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'YouTube needs a title.' },
        };
      }
      if (title.length > TITLE_LIMIT) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: `YouTube titles are limited to ${TITLE_LIMIT} characters.`,
          },
        };
      }
      if (description.length > DESCRIPTION_LIMIT) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: `YouTube descriptions are limited to ${DESCRIPTION_LIMIT} characters.`,
          },
        };
      }
      if (!PRIVACY.has(privacyStatus)) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: 'Privacy must be private, unlisted or public.',
          },
        };
      }
      if (!/^\d+$/.test(categoryId)) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'YouTube category must be a numeric id.' },
        };
      }
      if (youtubeTagsLength(tags) > TAG_CHAR_LIMIT) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: `YouTube tags are limited to ${TAG_CHAR_LIMIT} characters in total.`,
          },
        };
      }
      if (playlist.mode === 'new' && !playlist.title) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'A new playlist needs a title.' },
        };
      }
      if (playlist.title && playlist.title.length > 150) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'Playlist titles are limited to 150 characters.' },
        };
      }
      if (playlist.mode === 'new' && !PRIVACY.has(playlist.privacyStatus ?? 'private')) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: 'Playlist privacy must be private, unlisted or public.',
          },
        };
      }
      if (
        playlist.mode === 'existing' &&
        (!playlist.playlistId || !PLAYLIST_ID_RE.test(playlist.playlistId))
      ) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'Enter a valid YouTube playlist ID.' },
        };
      }
      if (!['youtube', 'creativeCommon'].includes(license)) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'License must be youtube or creativeCommon.' },
        };
      }
      let publishAt: string | undefined;
      if (rawPublishAt) {
        const parsed = new Date(rawPublishAt);
        if (Number.isNaN(parsed.getTime())) {
          return {
            status: 'pending',
            error: { code: 'validation_failed', message: 'Enter a valid scheduled publish time.' },
          };
        }
        if (privacyStatus !== 'private') {
          return {
            status: 'pending',
            error: {
              code: 'validation_failed',
              message: 'Scheduled videos must use private privacy until the publish time.',
            },
          };
        }
        publishAt = parsed.toISOString();
      }
      if (localizations && !defaultLanguage) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: 'Set a default language when adding localized metadata.',
          },
        };
      }
      if (!bytes || bytes.length === 0) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'Attach an MP4, MOV or WebM video.' },
        };
      }
      if (bytes.length > MAX_VIDEO_BYTES) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message: 'The Relay POC accepts videos up to 50 MB.',
          },
        };
      }

      const scope = String(cred.extra?.scope ?? '');
      if (scope && !scope.includes('youtube.upload')) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message: 'Reconnect the channel and grant the YouTube upload scope.',
          },
        };
      }
      if (playlist.mode !== 'none' && !hasPlaylistScope(scope)) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message:
              'Reconnect the YouTube channel and grant the playlist permission (youtube.force-ssl), then upload again.',
          },
        };
      }

      const contentType = (video?.contentType ?? 'video/mp4').toLowerCase();

      // 1. Initialize a resumable session. The Location URL is a capability URL
      // and is never logged or returned to a client.
      let init: Response;
      try {
        init = await fetch(`${UPLOAD_BASE}/videos?uploadType=resumable&part=snippet,status`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${cred.token}`,
            'content-type': 'application/json',
            'x-upload-content-type': contentType,
            'x-upload-content-length': String(bytes.length),
          },
          body: JSON.stringify({
            snippet: {
              title,
              description,
              categoryId,
              ...(tags.length > 0 ? { tags } : {}),
              ...(defaultLanguage ? { defaultLanguage } : {}),
              ...(defaultAudioLanguage ? { defaultAudioLanguage } : {}),
              ...(localizations ? { localizations } : {}),
            },
            status: {
              privacyStatus,
              selfDeclaredMadeForKids: madeForKids,
              license,
              embeddable,
              publicStatsViewable,
              ...(containsSyntheticMedia ? { containsSyntheticMedia: true } : {}),
              ...(publishAt ? { publishAt } : {}),
            },
            ...(paidPromotion
              ? { paidProductPlacementDetails: { hasPaidProductPlacement: true } }
              : {}),
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
      } catch (error) {
        return {
          status: 'pending',
          error: {
            code: 'provider_unavailable',
            message: `YouTube did not accept the upload session: ${(error as Error).message}`,
          },
        };
      }

      if (init.status === 401) {
        return {
          status: 'pending',
          error: { code: 'auth_expired', message: 'YouTube rejected the access token. Reconnect.' },
        };
      }
      if (init.status === 403) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message: 'YouTube refused the upload (quota or channel permission).',
          },
        };
      }
      if (!init.ok) {
        const detail = (await init.text().catch(() => '')).slice(0, 300);
        return {
          status: 'pending',
          error: {
            code: 'provider_rejected',
            message: `YouTube refused the upload session (${init.status}). ${detail}`.trim(),
          },
        };
      }

      const location = init.headers.get('location');
      let uploadUrl: URL;
      try {
        if (!location) throw new Error('missing Location');
        uploadUrl = new URL(location);
        const host = uploadUrl.hostname.toLowerCase();
        if (
          uploadUrl.protocol !== 'https:' ||
          !(host.endsWith('.googleapis.com') || host.endsWith('.googleusercontent.com'))
        ) {
          throw new Error('untrusted upload host');
        }
      } catch {
        return {
          status: 'pending',
          error: {
            code: 'provider_rejected',
            message: 'YouTube returned an unsafe upload URL.',
          },
        };
      }

      // 2. Upload the bytes in bounded chunks. 308 is progress, not a redirect.
      for (let start = 0; start < bytes.length; start += CHUNK_BYTES) {
        const end = Math.min(start + CHUNK_BYTES, bytes.length) - 1;
        const chunk = new Uint8Array(bytes.subarray(start, end + 1));

        let response: Response;
        try {
          response = await fetch(uploadUrl, {
            method: 'PUT',
            headers: {
              authorization: `Bearer ${cred.token}`,
              'content-type': contentType,
              'content-range': `bytes ${start}-${end}/${bytes.length}`,
            },
            body: chunk,
            redirect: 'manual',
            signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
          });
        } catch (error) {
          return {
            status: 'pending',
            error: {
              code: 'provider_unavailable',
              message: `The upload was interrupted at byte ${start}: ${(error as Error).message}. Verify whether the video exists before retrying.`,
            },
          };
        }

        if (response.status === 308) continue;

        if (response.status === 401) {
          return {
            status: 'pending',
            error: { code: 'auth_expired', message: 'YouTube rejected the access token. Reconnect.' },
          };
        }
        if (response.status === 403) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'YouTube refused the upload (quota or channel permission).',
            },
          };
        }
        if (response.status === 429 || response.status >= 500) {
          return {
            status: 'pending',
            error: {
              code: 'provider_unavailable',
              message: `YouTube temporarily refused the upload (${response.status}).`,
            },
          };
        }
        if (!response.ok) {
          const detail = (await response.text().catch(() => '')).slice(0, 300);
          return {
            status: 'pending',
            error: {
              code: 'provider_rejected',
              message: `YouTube refused the upload (${response.status}). ${detail}`.trim(),
            },
          };
        }

        const payload = (await response.json().catch(() => ({}))) as { id?: string };
        if (!payload.id) {
          return {
            status: 'pending',
            error: {
              code: 'unknown_outcome',
              message: 'YouTube accepted the bytes but returned no video id; verify before retrying.',
            },
          };
        }

        // The video is already uploaded and public/private as requested. A
        // thumbnail/playlist failure must not mark the upload failed or trigger
        // a duplicate re-upload.
        const postUploadFailures: string[] = [];
        if (thumbnail?.bytes && thumbnail.contentType) {
          try {
            await setYoutubeThumbnail(
              cred.token,
              payload.id,
              thumbnail.bytes,
              thumbnail.contentType
            );
          } catch (error) {
            postUploadFailures.push(`thumbnail: ${(error as Error).message}`);
          }
        }

        if (playlist.mode !== 'none') {
          try {
            const playlistId =
              playlist.mode === 'new'
                ? await createYoutubePlaylist(
                    cred.token,
                    playlist.title ?? title,
                    playlist.privacyStatus ?? 'private'
                  )
                : playlist.playlistId!;
            await insertYoutubePlaylistItem(cred.token, playlistId, payload.id);
          } catch (error) {
            postUploadFailures.push(`playlist: ${(error as Error).message}`);
          }
        }

        return {
          status: 'published',
          platformPostRef: payload.id,
          platformUrl: `https://youtu.be/${payload.id}`,
          ...(postUploadFailures.length > 0
            ? {
                error: {
                  code: 'post_upload_failed',
                  message: `Video uploaded, but: ${postUploadFailures.join('; ')}`,
                },
              }
            : {}),
        };
      }

      return {
        status: 'pending',
        error: {
          code: 'unknown_outcome',
          message: 'The upload finished without a video id; verify before retrying.',
        },
      };
    },

    async status(_acct: Account, cred: Credential, videoId: string) {
      let response: Response;
      try {
        response = await fetch(
          `${API_BASE}/videos?part=status,processingDetails&id=${encodeURIComponent(videoId)}`,
          {
            headers: { authorization: `Bearer ${cred.token}` },
            redirect: 'error',
            signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
          }
        );
      } catch (error) {
        throw new ProviderUnavailable(`YouTube is unreachable: ${(error as Error).message}`);
      }

      if (response.status === 401) {
        throw new AuthExpired('YouTube rejected the access token. Reconnect the channel.');
      }
      if (!response.ok) {
        throw new ProviderUnavailable(`YouTube rejected the status request (${response.status}).`);
      }

      const payload = (await response.json().catch(() => ({}))) as {
        items?: Array<{
          status?: { uploadStatus?: string; privacyStatus?: string };
          processingDetails?: { processingStatus?: string };
        }>;
      };
      const item = payload.items?.[0];

      return {
        uploadStatus: item?.status?.uploadStatus,
        processingStatus: item?.processingDetails?.processingStatus,
        privacyStatus: item?.status?.privacyStatus,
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
