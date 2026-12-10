import {
  assertGroup,
  assertWritable,
  resolveApiKey,
  type ResourceGroup,
  type Scope,
} from '@relay/core';
import type { NextRequest } from 'next/server';

/**
 * One place that resolves the caller, checks the group, and shapes every error.
 *
 * A route handler never constructs a scope itself and never guesses a tenant
 * from the request body — the credential decides, and the body may only *name*
 * a target, which is then authorised.
 */

export interface AuthOk {
  ok: true;
  scope: Scope;
}

export interface AuthFail {
  ok: false;
  status: number;
  body: unknown;
}

export async function authenticate(
  request: NextRequest,
  group: ResourceGroup,
  options: { write?: boolean } = {}
): Promise<AuthOk | AuthFail> {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';

  if (!token) {
    return fail(401, 'unauthorized', 'A bearer token is required.');
  }

  const resolved = await resolveApiKey(token);
  if (!resolved) {
    return fail(401, 'unauthorized', 'That API key is invalid, revoked or expired.');
  }

  try {
    assertGroup(resolved.scope, group);
    if (options.write) assertWritable(resolved.apiKey.permission);
  } catch (error) {
    return fail(403, 'insufficient_permissions', (error as Error).message);
  }

  return { ok: true, scope: resolved.scope };
}

export function fail(status: number, code: string, message: string, details?: unknown): AuthFail {
  return {
    ok: false,
    status,
    body: { error: { code, type: typeFor(status), message, details, requestId: requestId() } },
  };
}

function typeFor(status: number): string {
  if (status === 400) return 'validation';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status === 502) return 'provider_unavailable';
  return 'internal';
}

export function requestId(): string {
  return `req_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Every failure path returns one of the documented codes. A bare message is not
 * an error contract.
 */
export function toResponse(error: unknown): { status: number; body: unknown } {
  const record = error as { status?: number; code?: string; message?: string; details?: unknown };

  if (typeof record?.status === 'number' && typeof record?.code === 'string') {
    return {
      status: record.status,
      body: {
        error: {
          code: record.code,
          type: typeFor(record.status),
          message: record.message ?? 'Request failed.',
          details: record.details,
          requestId: requestId(),
        },
      },
    };
  }

  return {
    status: 500,
    body: {
      error: {
        code: 'internal',
        type: 'internal',
        message: 'Unexpected error.',
        requestId: requestId(),
      },
    },
  };
}

/** Wraps a handler so no route has to repeat try/catch or the envelope. */
export function handler<T>(
  fn: (request: NextRequest, scope: Scope) => Promise<T>,
  group: ResourceGroup,
  options: { write?: boolean; successStatus?: number } = {}
) {
  return async (request: NextRequest): Promise<Response> => {
    const auth = await authenticate(request, group, options);
    if (!auth.ok) return Response.json(auth.body, { status: auth.status });

    try {
      const result = await fn(request, auth.scope);
      // A route may return its own Response (a replay, a 201, a redirect).
      if (result instanceof Response) return result;
      return Response.json({ data: result }, { status: options.successStatus ?? 200 });
    } catch (error) {
      const shaped = toResponse(error);
      if (shaped.status >= 500) console.error('[api]', error);
      return Response.json(shaped.body, { status: shaped.status });
    }
  };
}

/**
 * Layer 1: the key covers a retried transport. Layer 2 is the request id and an
 * identical body; layer 3 lives on post_targets and is checked in publishing.
 */
export function idempotencyKey(request: NextRequest): string | null {
  return request.headers.get('idempotency-key');
}
