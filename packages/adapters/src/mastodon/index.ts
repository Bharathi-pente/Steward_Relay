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
import {
  DEFAULT_MASTODON_SCOPES,
  canonicalizeMastodonOrigin,
  fetchMastodonInstanceInfo,
  mastodonFetch,
} from './http';

/**
 * Mastodon — publishing through a connected user's chosen instance.
 *
 * Mastodon instances are user-controlled origins, so every request goes through
 * the helper that rejects unsafe URLs, disables redirects and applies a timeout.
 * OAuth client registrations are per instance; accounts are addressed by
 * "<origin>|<providerAccountId>" so identical numeric IDs on different servers
 * never collide.
 */

const MAX_MEDIA_FALLBACK = 4;
const VISIBILITIES = new Set(['public', 'unlisted', 'private']);

const IMAGE_OR_VIDEO = /^(image|video)\//;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function credentialOrigin(cred: Credential): string {
  const extra = cred.extra?.instanceOrigin;
  if (extra) return canonicalizeMastodonOrigin(extra);
  const ref = String(cred.accountRef ?? '');
  if (ref.includes('|')) return canonicalizeMastodonOrigin(ref.slice(0, ref.indexOf('|')));
  throw new ValidationFailed(
    'Mastodon instance origin is missing from this credential. Reconnect the account.'
  );
}

function mediaFileName(media: ResolvedMedia, index: number): string {
  if (media.filename) return media.filename;
  const contentType = (media.contentType ?? '').toLowerCase();
  const ext = contentType === 'image/png'
    ? 'png'
    : contentType === 'image/gif'
      ? 'gif'
      : contentType === 'image/jpeg'
        ? 'jpg'
        : contentType === 'video/quicktime'
          ? 'mov'
          : contentType === 'video/webm'
            ? 'webm'
            : 'mp4';
  return `relay-media-${index + 1}.${ext}`;
}

interface MediaUploadResult {
  id?: string;
  error?: { code: string; message: string };
}

async function uploadMastodonMedia(
  origin: string,
  token: string,
  media: ResolvedMedia,
  altText: string | undefined,
  index: number
): Promise<MediaUploadResult> {
  const bytes = media.bytes;
  if (!bytes || bytes.length === 0) {
    return { error: { code: 'validation_failed', message: 'The attachment could not be read.' } };
  }
  const contentType = (media.contentType ?? '').toLowerCase();
  if (!IMAGE_OR_VIDEO.test(contentType)) {
    return {
      error: {
        code: 'platform_limitation',
        message: 'Mastodon accepts image or video attachments.',
      },
    };
  }

  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(bytes)], { type: contentType }),
    mediaFileName(media, index)
  );
  if (altText?.trim()) form.append('description', altText.trim().slice(0, 1500));

  let response: Response;
  try {
    response = await mastodonFetch(
      origin,
      '/api/v2/media',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        body: form,
      },
      60_000
    );
  } catch (error) {
    return {
      error: {
        code: 'provider_unavailable',
        message: `Uploading media to Mastodon failed: ${(error as Error).message}.`,
      },
    };
  }

  if (response.status === 401) {
    return {
      error: { code: 'auth_expired', message: 'Mastodon rejected the token. Reconnect the account.' },
    };
  }
  if (response.status === 403) {
    return {
      error: {
        code: 'platform_limitation',
        message: 'Mastodon refused the media upload. Check the granted media scope.',
      },
    };
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    return {
      error: {
        code: response.status === 413 || response.status === 422 ? 'platform_limitation' : 'provider_rejected',
        message: `Mastodon refused the media upload (${response.status}). ${detail}`.trim(),
      },
    };
  }

  const data = (await response.json().catch(() => null)) as
    | { id?: string | number; url?: string | null }
    | null;
  if (data?.id === undefined || data?.id === null) {
    return {
      error: { code: 'provider_unavailable', message: 'Mastodon did not return a media id.' },
    };
  }
  const mediaId = String(data.id);
  if (response.status !== 202 && data.url) return { id: mediaId };

  // Processing is asynchronous on many instances (especially video). Poll a
  // bounded number of times; a timeout is reported for safe reconciliation.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await delay(1000);
    try {
      const poll = await mastodonFetch(origin, `/api/v1/media/${encodeURIComponent(mediaId)}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      });
      if (poll.status === 401) {
        return {
          error: { code: 'auth_expired', message: 'Mastodon rejected the token. Reconnect the account.' },
        };
      }
      if (poll.status === 200) {
        const status = (await poll.json().catch(() => null)) as { url?: string | null } | null;
        if (status?.url) return { id: mediaId };
      }
    } catch {
      // transient poll failure; keep the bounded loop going
    }
  }

  return {
    error: {
      code: 'provider_unavailable',
      message: 'Mastodon is still processing the uploaded media. Check before retrying.',
    },
  };
}

export const mastodonAdapter: PlatformAdapter = {
  key: 'mastodon',

  capabilities: {
    publish: true,
    inbox: false,
    analytics: false,
    media: { maxItems: MAX_MEDIA_FALLBACK, images: true, video: true, maxBytes: 20 * 1024 * 1024 },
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
      replyWindowHours: null,
      requiresTemplate: false,
      canStartConversation: false,
      perMessageStatus: false,
    },
  } satisfies AdapterCapabilities,

  connect: {
    async start(ctx: ConnectCtx, req) {
      if (!ctx.instanceOrigin) {
        throw new ValidationFailed('Enter a Mastodon instance domain before connecting.');
      }
      const origin = canonicalizeMastodonOrigin(ctx.instanceOrigin);
      if (!ctx.app?.clientId || !ctx.app.redirectUri) {
        throw new ValidationFailed(
          'Mastodon app registration is missing. Start again from Channels → Mastodon.'
        );
      }

      const scopes = (ctx.app.scopes ?? DEFAULT_MASTODON_SCOPES.join(' '))
        .split(/\s+/)
        .filter(Boolean);
      const state = crypto.randomBytes(32).toString('hex');
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: ctx.app.clientId,
        redirect_uri: ctx.app.redirectUri,
        scope: scopes.join(' '),
        state,
      });
      if (req.codeChallenge) {
        params.set('code_challenge', req.codeChallenge);
        params.set('code_challenge_method', req.codeChallengeMethod ?? 'S256');
      }

      return {
        kind: 'redirect' as const,
        url: `${origin}/oauth/authorize?${params.toString()}`,
        state,
      };
    },

    async complete(ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const data = payload as {
        code?: string;
        instanceOrigin?: string;
        codeVerifier?: string;
      };
      const code = String(data?.code ?? '').trim();
      if (!code) throw new ValidationFailed('Mastodon returned no authorization code.');

      const originInput = data?.instanceOrigin ?? ctx.instanceOrigin ?? '';
      if (!originInput) throw new ValidationFailed('Mastodon instance origin is missing.');
      const origin = canonicalizeMastodonOrigin(originInput);

      if (!ctx.app?.clientId || !ctx.app.clientSecret || !ctx.app.redirectUri) {
        throw new ValidationFailed('Mastodon app registration is missing.');
      }

      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: ctx.app.clientId,
        client_secret: ctx.app.clientSecret,
        redirect_uri: ctx.app.redirectUri,
      });
      if (data?.codeVerifier) body.set('code_verifier', data.codeVerifier);

      let tokenResponse: Response;
      try {
        tokenResponse = await mastodonFetch(origin, '/oauth/token', {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: body.toString(),
        });
      } catch (error) {
        throw new ValidationFailed(`Mastodon token request failed: ${(error as Error).message}`);
      }
      const token = (await tokenResponse.json().catch(() => null)) as
        | {
            access_token?: string;
            scope?: string;
            token_type?: string;
            error?: string;
            error_description?: string;
          }
        | null;
      if (!tokenResponse.ok || !token?.access_token) {
        throw new ValidationFailed(
          `Mastodon refused authorization: ${token?.error_description ?? token?.error ?? tokenResponse.status}`
        );
      }
      const accessToken = token.access_token;

      let verifyResponse: Response;
      try {
        verifyResponse = await mastodonFetch(origin, '/api/v1/accounts/verify_credentials', {
          headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        });
      } catch (error) {
        throw new ValidationFailed(`Mastodon verification failed: ${(error as Error).message}`);
      }
      const account = (await verifyResponse.json().catch(() => null)) as
        | {
            id?: string | number;
            acct?: string;
            username?: string;
            display_name?: string;
            avatar?: string;
            url?: string;
          }
        | null;
      if (!verifyResponse.ok || account?.id === undefined || account?.id === null) {
        throw new ValidationFailed('Mastodon rejected the token while verifying the account.');
      }

      const providerAccountId = String(account.id);
      const host = new URL(origin).hostname;
      const acct = account.acct || account.username || providerAccountId;
      const displayName = account.display_name?.trim() || `@${acct}@${host}`;
      const username = `@${acct}@${host}`;
      const platformAccountRef = `${origin}|${providerAccountId}`;

      let instanceInfo = {
        maxCharacters: 500,
        maxMediaAttachments: MAX_MEDIA_FALLBACK,
        version: '',
      };
      try {
        const discovered = await fetchMastodonInstanceInfo(origin);
        instanceInfo = {
          maxCharacters: discovered.maxCharacters,
          maxMediaAttachments: discovered.maxMediaAttachments,
          version: discovered.version,
        };
      } catch {
        // discovery is best-effort; the account is still valid
      }

      const extra: Record<string, string> = {
        instanceOrigin: origin,
        providerAccountId,
        acct,
        scope: token.scope ?? DEFAULT_MASTODON_SCOPES.join(' '),
        maxCharacters: String(instanceInfo.maxCharacters),
        maxMediaAttachments: String(instanceInfo.maxMediaAttachments),
        instanceVersion: instanceInfo.version,
        tokenType: token.token_type ?? 'Bearer',
      };
      if (account.avatar) extra.avatarUrl = account.avatar;

      return {
        platformAccountRef,
        displayName,
        credential: {
          token: accessToken,
          accountRef: platformAccountRef,
          extra,
        },
      };
    },

    async health(_account: Account, cred: Credential): Promise<AccountHealth> {
      try {
        const origin = credentialOrigin(cred);
        const response = await mastodonFetch(origin, '/api/v1/accounts/verify_credentials', {
          headers: { authorization: `Bearer ${cred.token}`, accept: 'application/json' },
        });
        if (response.status === 401 || response.status === 403) {
          return {
            tokenValid: false,
            canPost: false,
            canFetch: false,
            needsReconnect: true,
            issues: ['Mastodon rejected the stored token. Reconnect the account.'],
          };
        }
        if (!response.ok) {
          return {
            tokenValid: false,
            canPost: false,
            canFetch: false,
            needsReconnect: false,
            issues: [`Mastodon health check failed (${response.status}).`],
          };
        }
        const scope = String(cred.extra?.scope ?? '');
        const canPost = scope ? scope.includes('write:statuses') : true;
        const issues: string[] = [];
        if (!canPost) issues.push('Reconnect and grant write:statuses.');
        return { tokenValid: true, canPost, canFetch: true, needsReconnect: false, issues };
      } catch (error) {
        return {
          tokenValid: false,
          canPost: false,
          canFetch: false,
          needsReconnect: false,
          issues: [(error as Error).message],
        };
      }
    },

    async disconnect() {
      // Local disconnect removes the stored token; the operator can revoke it
      // from Mastodon preferences if desired. Provider posts are never deleted.
    },
  },

  publish: {
    async validate(draft: PostDraft, target: PostTarget): Promise<ValidationIssue[]> {
      const issues: ValidationIssue[] = [];
      const text = (draft.content ?? '').trim();
      const visibility = String(target.options?.visibility ?? 'public');
      const spoiler = String(target.options?.spoilerText ?? '');

      if (!text) issues.push({ field: 'content', message: 'Mastodon needs text to publish.' });
      if (!VISIBILITIES.has(visibility)) {
        issues.push({
          field: 'visibility',
          message: 'Mastodon visibility must be public, unlisted or private.',
        });
      }
      if (spoiler.length > 500) {
        issues.push({ field: 'spoilerText', message: 'Content warning is limited to 500 characters.' });
      }
      return issues;
    },

    async execute(
      target: PostTarget,
      media: ResolvedMedia[],
      cred: Credential
    ): Promise<PublishResult> {
      const text = (target.content ?? '').trim();
      const visibility = String(target.options?.visibility ?? 'public');
      const spoilerText = String(target.options?.spoilerText ?? '').trim();
      const sensitive = Boolean(target.options?.sensitive);

      if (!text) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'Mastodon needs text to publish.' },
        };
      }
      if (!VISIBILITIES.has(visibility)) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: 'Mastodon visibility must be public, unlisted or private.',
          },
        };
      }
      if (spoilerText.length > 500) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'Content warning is limited to 500 characters.' },
        };
      }

      let origin: string;
      try {
        origin = credentialOrigin(cred);
      } catch (error) {
        return {
          status: 'pending',
          error: { code: 'not_connected', message: (error as Error).message },
        };
      }

      const maxCharacters = Number(cred.extra?.maxCharacters ?? 500) || 500;
      if ([...text].length > maxCharacters) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message: `This Mastodon instance allows ${maxCharacters} characters.`,
          },
        };
      }

      const attachments = (media ?? []).filter((item) => Boolean(item.bytes && item.bytes.length > 0));
      if (attachments.length > 0) {
        const maxAttachments = Number(cred.extra?.maxMediaAttachments ?? MAX_MEDIA_FALLBACK) || MAX_MEDIA_FALLBACK;
        if (attachments.length > maxAttachments) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: `This Mastodon instance allows up to ${maxAttachments} media attachments per post.`,
            },
          };
        }
      }

      const altTexts = Array.isArray(target.options?.mediaAltTexts)
        ? (target.options.mediaAltTexts as unknown[]).map((value) => String(value ?? ''))
        : [];

      const mediaIds: string[] = [];
      for (let index = 0; index < attachments.length; index += 1) {
        const uploaded = await uploadMastodonMedia(
          origin,
          cred.token,
          attachments[index]!,
          altTexts[index],
          index
        );
        if (uploaded.error) return { status: 'pending', error: uploaded.error };
        mediaIds.push(uploaded.id!);
      }

      const body: Record<string, unknown> = {
        status: text,
        visibility,
      };
      if (mediaIds.length > 0) body.media_ids = mediaIds;
      if (sensitive) body.sensitive = true;
      if (spoilerText) body.spoiler_text = spoilerText;

      let response: Response;
      try {
        response = await mastodonFetch(origin, '/api/v1/statuses', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${cred.token}`,
            accept: 'application/json',
            'content-type': 'application/json',
            'Idempotency-Key': `${target.postId}:${target.accountId}`,
          },
          body: JSON.stringify(body),
        });
      } catch (error) {
        return {
          status: 'pending',
          error: {
            code: 'provider_unavailable',
            message: `No response from Mastodon: ${(error as Error).message}. The post may exist — check before retrying.`,
          },
        };
      }

      if (response.status === 401) {
        return {
          status: 'pending',
          error: { code: 'auth_expired', message: 'Mastodon rejected the token. Reconnect the account.' },
        };
      }
      if (response.status === 403) {
        const detail = (await response.text().catch(() => '')).slice(0, 300);
        return {
          status: 'pending',
          error: { code: 'platform_limitation', message: `Mastodon refused the post (403). ${detail}`.trim() },
        };
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 300);
        return {
          status: 'pending',
          error: {
            code: response.status === 429 || response.status >= 500 ? 'provider_unavailable' : 'provider_rejected',
            message: `Mastodon refused the post (${response.status}). ${detail}`.trim(),
          },
        };
      }

      const created = (await response.json().catch(() => null)) as
        | { id?: string | number; url?: string }
        | null;
      if (created?.id === undefined || created?.id === null) {
        return {
          status: 'pending',
          error: {
            code: 'unknown_outcome',
            message: 'Mastodon accepted the request but returned no post id; verify before retrying.',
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
