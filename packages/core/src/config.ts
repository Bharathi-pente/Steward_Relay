import { config as loadEnv } from 'dotenv';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/**
 * Local development reads the repository-root .env regardless of the working
 * directory. In a deployed environment the values arrive from the platform's
 * secret store and no file exists — dotenv then does nothing.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
// packages/core/src → repo root
const repoRoot = path.resolve(here, '..', '..', '..');

loadEnv({ path: path.join(repoRoot, '.env') });
loadEnv(); // also honour a .env in the current working directory, if present

/**
 * Validated at import. A missing or malformed secret throws here, at boot,
 * rather than on the first webhook where the failure is silent.
 */
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),

  S3_ENDPOINT: z.string().url().optional(),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),

  CREDENTIAL_ENCRYPTION_KEY: z
    .string()
    .min(1, 'CREDENTIAL_ENCRYPTION_KEY is required'),

  PUBLIC_BASE_URL: z.string().url(),
  /**
   * Optional file holding the current public base URL.
   *
   * A quick tunnel gets a new hostname every time cloudflared restarts, so the
   * value cannot live only in .env — that would require editing a file and
   * restarting two processes each time. The tunnel supervisor writes this file;
   * Relay reads it on every use and falls back to PUBLIC_BASE_URL.
   */
  PUBLIC_BASE_URL_FILE: z.string().optional(),
  APP_URL: z.string().url(),
  AUTH_SECRET: z.string().min(1, 'AUTH_SECRET is required'),

  TELEGRAM_WEBHOOK_SECRET: z.string().optional(),
  SLACK_SIGNING_SECRET: z.string().optional(),
  WHATSAPP_ENABLED: z.enum(['true', 'false']).optional(),
  WHATSAPP_APP_ID: z.string().optional(),
  WHATSAPP_GRAPH_API_VERSION: z
    .string()
    .regex(/^v\d+\.\d+$/, 'WHATSAPP_GRAPH_API_VERSION must look like v27.0')
    .optional(),
  WHATSAPP_APP_SECRET: z.string().optional(),
  WHATSAPP_VERIFY_TOKEN: z.string().optional(),

  /** LinkedIn developer application. Optional: Relay runs without it. */
  LINKEDIN_CLIENT_ID: z.string().optional(),
  LINKEDIN_CLIENT_SECRET: z.string().optional(),
  LINKEDIN_REDIRECT_URI: z.string().url().optional(),
  LINKEDIN_SCOPES: z.string().optional(),

  /** Slack operator application (signing secret is in the channel block). */
  SLACK_CLIENT_ID: z.string().optional(),
  SLACK_CLIENT_SECRET: z.string().optional(),
  SLACK_REDIRECT_URI: z.string().url().optional(),
  SLACK_SCOPES: z.string().optional(),

  /** Discord operator bot. Optional: Relay runs without it. */
  DISCORD_CLIENT_ID: z.string().optional(),
  DISCORD_CLIENT_SECRET: z.string().optional(),
  DISCORD_BOT_TOKEN: z.string().optional(),
  DISCORD_REDIRECT_URI: z.string().url().optional(),

  /** Blogger/Google OAuth application. Optional: Relay runs without it. */
  BLOGGER_CLIENT_ID: z.string().optional(),
  BLOGGER_CLIENT_SECRET: z.string().optional(),
  BLOGGER_REDIRECT_URI: z.string().url().optional(),
  BLOGGER_SCOPES: z.string().optional(),

  /** Mastodon connector. Apps are registered per instance; only the relay callback is env. */
  MASTODON_REDIRECT_URI: z.string().url().optional(),
  MASTODON_HTTP_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  MASTODON_SYNC_INTERVAL_SECONDS: z.coerce.number().int().nonnegative().optional(),

  /** Facebook Pages connector. Optional: Relay runs without it. */
  FACEBOOK_ENABLED: z.enum(['true', 'false']).optional(),
  FACEBOOK_APP_ID: z.string().optional(),
  FACEBOOK_APP_SECRET: z.string().optional(),
  FACEBOOK_GRAPH_API_VERSION: z.string().optional(),
  FACEBOOK_REDIRECT_URI: z.string().url().optional(),
  FACEBOOK_SCOPES: z.string().optional(),
  FACEBOOK_LOGIN_MODE: z.enum(['standard', 'business']).optional(),
  FACEBOOK_LOGIN_CONFIG_ID: z.string().optional(),
  FACEBOOK_WEBHOOK_VERIFY_TOKEN: z.string().optional(),
  FACEBOOK_MESSAGING_ENABLED: z.enum(['true', 'false']).optional(),
  FACEBOOK_COMMENTS_ENABLED: z.enum(['true', 'false']).optional(),
  FACEBOOK_VIDEO_ENABLED: z.enum(['true', 'false']).optional(),

  /** Instagram connector (Instagram API with Instagram Login). Optional. */
  INSTAGRAM_ENABLED: z.enum(['true', 'false']).optional(),
  INSTAGRAM_APP_ID: z.string().optional(),
  INSTAGRAM_APP_SECRET: z.string().optional(),
  INSTAGRAM_GRAPH_API_VERSION: z.string().optional(),
  INSTAGRAM_REDIRECT_URI: z.string().url().optional(),
  INSTAGRAM_SCOPES: z.string().optional(),
  /** 'unified' = Facebook Login for Business; 'instagram' = standalone Instagram Login. */
  INSTAGRAM_LOGIN_MODE: z.enum(['instagram', 'unified']).optional(),
  /** Facebook Login for Business configuration ID (non-secret) for Unified Login. */
  INSTAGRAM_LOGIN_CONFIG_ID: z.string().optional(),
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: z.string().optional(),
  INSTAGRAM_MESSAGING_ENABLED: z.enum(['true', 'false']).optional(),
  INSTAGRAM_COMMENTS_ENABLED: z.enum(['true', 'false']).optional(),

  /**
   * HMAC secret for short-lived public media URLs (Instagram fetches images
   * from Meta's servers without a Relay session). Falls back to a key derived
   * from AUTH_SECRET so a single-instance deployment works without extra setup.
   */
  MEDIA_PUBLIC_SECRET: z.string().optional(),

  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(5),
  ANALYTICS_CONCURRENCY: z.coerce.number().int().positive().default(5),
  INGRESS_PORT: z.coerce.number().int().positive().default(4000),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');
  throw new Error(
    `Invalid configuration. The process will not start.\n${issues}\n\nCopy .env.example to .env and fill every value.`
  );
}

export const config = parsed.data;
export type Config = typeof config;

/** Where the tunnel supervisor writes the current public URL. */
export const publicBaseUrlFile = path.resolve(
  repoRoot,
  config.PUBLIC_BASE_URL_FILE ?? '.public-url'
);

/**
 * The base URL a provider should call right now.
 *
 * Read per use, not once at boot: a quick tunnel's hostname changes without
 * Relay restarting, and every webhook URL we hand out (Telegram registration,
 * the iMessage card, LoopMessage's dashboard) has to follow it. The file wins
 * while it exists and holds something valid; otherwise the static .env value.
 */
export function publicBaseUrl(): string {
  // Tests must be deterministic; a leftover .public-url on a developer machine
  // must not change what a test asserts.
  if (config.NODE_ENV === 'test') return config.PUBLIC_BASE_URL.replace(/\/+$/, '');

  try {
    const fromFile = readFileSync(publicBaseUrlFile, 'utf8').trim();
    if (/^https?:\/\/[^\s]+$/.test(fromFile)) return fromFile.replace(/\/+$/, '');
  } catch {
    // No supervisor running: fall through to the configured value.
  }

  return config.PUBLIC_BASE_URL.replace(/\/+$/, '');
}
