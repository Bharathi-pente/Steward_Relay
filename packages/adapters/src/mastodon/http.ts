import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { ValidationFailed } from '../types';

export const DEFAULT_MASTODON_SCOPES = [
  'read:accounts',
  'read:statuses',
  'read:notifications',
  'write:statuses',
  'write:media',
];

const DEFAULT_TIMEOUT_MS = Number(process.env.MASTODON_HTTP_TIMEOUT_MS ?? 15000) || 15000;

function isBlockedIPv4(ip: string): boolean {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

export function isPrivateOrReservedAddress(address: string): boolean {
  const ip = address.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!ip) return true;
  if (net.isIPv4(ip)) return isBlockedIPv4(ip);
  if (!net.isIPv6(ip)) return true;
  const bare = ip.split('%')[0]!;
  if (bare === '::' || bare === '::1') return true;
  if (bare.startsWith('::ffff:')) {
    const mapped = bare.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return isBlockedIPv4(mapped);
    return true;
  }
  if (bare.startsWith('fc') || bare.startsWith('fd')) return true;
  if (/^fe[89ab]/.test(bare)) return true;
  if (bare.startsWith('ff')) return true;
  if (bare.startsWith('2001:db8:')) return true;
  if (bare.startsWith('64:ff9b:')) return true;
  if (bare.startsWith('100::')) return true;
  return false;
}

/**
 * Syntax-only origin validation. Accepts a bare domain (mastodon.social) or an
 * https origin; rejects paths, ports, credentials and IP literals. DNS checks
 * happen in validateMastodonOrigin before any request is made.
 */
export function canonicalizeMastodonOrigin(input: string): string {
  let value = String(input ?? '').trim().toLowerCase();
  if (!value) throw new ValidationFailed('Enter a Mastodon instance domain.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(value)) value = `https://${value}`;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ValidationFailed('Enter a valid Mastodon instance domain.');
  }
  if (url.protocol !== 'https:') {
    throw new ValidationFailed('Mastodon instances must use https://.');
  }
  if (url.username || url.password) {
    throw new ValidationFailed('Instance URLs must not contain credentials.');
  }
  if (url.port && url.port !== '443') {
    throw new ValidationFailed('Instance URLs must use the standard HTTPS port.');
  }
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new ValidationFailed('Enter only the instance domain, without a path or query.');
  }

  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost')) {
    throw new ValidationFailed('Loopback instance domains are refused.');
  }
  if (net.isIP(host.replace(/^\[|\]$/g, ''))) {
    throw new ValidationFailed('IP addresses are not accepted as Mastodon instances.');
  }
  if (!host.includes('.') || !/^[a-z0-9.-]+$/.test(host) || host.startsWith('-') || host.startsWith('.')) {
    throw new ValidationFailed('Enter a valid public Mastodon instance domain.');
  }
  return `https://${host}`;
}

/** Validate DNS answers at connection time; reject private/reserved addresses. */
export async function validateMastodonOrigin(input: string): Promise<string> {
  const origin = canonicalizeMastodonOrigin(input);
  const host = new URL(origin).hostname;
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch (error) {
    throw new ValidationFailed(`Could not resolve Mastodon instance ${host}: ${(error as Error).message}`);
  }
  if (addresses.length === 0) {
    throw new ValidationFailed(`Could not resolve Mastodon instance ${host}.`);
  }
  if (addresses.some((entry) => isPrivateOrReservedAddress(entry.address))) {
    throw new ValidationFailed('Mastodon instance resolves to a private or reserved address.');
  }
  return origin;
}

export async function mastodonFetch(
  origin: string,
  path: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<Response> {
  const normalized = canonicalizeMastodonOrigin(origin);
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    throw new ValidationFailed('Invalid Mastodon API path.');
  }
  const url = `${normalized}${path}`;
  return fetch(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export interface MastodonInstanceInfo {
  origin: string;
  version: string;
  maxCharacters: number;
  maxMediaAttachments: number;
  supportsPkce: boolean;
}

function supportsPkceVersion(version: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 4 || (major === 4 && minor >= 3);
}

/** Read instance metadata from an already-trusted canonical origin. */
export async function fetchMastodonInstanceInfo(input: string): Promise<MastodonInstanceInfo> {
  const origin = canonicalizeMastodonOrigin(input);
  let response: Response;
  try {
    response = await mastodonFetch(origin, '/api/v2/instance', {
      headers: { accept: 'application/json' },
    });
  } catch (error) {
    if (error instanceof ValidationFailed) throw error;
    throw new ValidationFailed(`Mastodon instance is unreachable: ${(error as Error).message}`);
  }
  if (!response.ok) {
    throw new ValidationFailed(
      `Mastodon instance refused discovery (${response.status}). Check the domain and try again.`
    );
  }
  const data = (await response.json().catch(() => null)) as
    | {
        version?: string;
        configuration?: {
          statuses?: { max_characters?: number; max_media_attachments?: number };
        };
      }
    | null;
  const version = typeof data?.version === 'string' ? data.version : '';
  const maxCharacters = Number(data?.configuration?.statuses?.max_characters ?? 500);
  const maxMediaAttachments = Number(data?.configuration?.statuses?.max_media_attachments ?? 4);
  return {
    origin,
    version,
    maxCharacters: Number.isFinite(maxCharacters) && maxCharacters > 0 ? maxCharacters : 500,
    maxMediaAttachments:
      Number.isFinite(maxMediaAttachments) && maxMediaAttachments > 0 ? maxMediaAttachments : 4,
    supportsPkce: supportsPkceVersion(version),
  };
}

export async function discoverMastodonInstance(input: string): Promise<MastodonInstanceInfo> {
  const origin = await validateMastodonOrigin(input);
  return fetchMastodonInstanceInfo(origin);
}

export interface RegisteredMastodonApp {
  clientId: string;
  clientSecret: string;
}

export async function registerMastodonApp(input: {
  origin: string;
  redirectUri: string;
  scopes: string[];
  website?: string;
}): Promise<RegisteredMastodonApp> {
  const origin = canonicalizeMastodonOrigin(input.origin);
  const body = new URLSearchParams({
    client_name: 'Relay',
    redirect_uris: input.redirectUri,
    scopes: input.scopes.join(' '),
    ...(input.website ? { website: input.website } : {}),
  });
  let response: Response;
  try {
    response = await mastodonFetch(origin, '/api/v1/apps', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
  } catch (error) {
    if (error instanceof ValidationFailed) throw error;
    throw new ValidationFailed(`Could not register the Relay app on this Mastodon instance: ${(error as Error).message}`);
  }
  const data = (await response.json().catch(() => null)) as
    | { client_id?: string; client_secret?: string; error?: string }
    | null;
  if (!response.ok || !data?.client_id || !data?.client_secret) {
    const detail = data?.error ? ` (${data.error})` : '';
    throw new ValidationFailed(
      `Mastodon refused app registration (${response.status})${detail}. Check the instance and OAuth scope support.`
    );
  }
  return { clientId: data.client_id, clientSecret: data.client_secret };
}
