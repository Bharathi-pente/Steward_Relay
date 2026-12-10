import { NextRequest } from 'next/server';
import {
  isDeliverableUrl,
  listEndpoints,
  registerEndpoint,
  removeEndpoint,
} from '@relay/core';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Outbound webhook subscriptions.
 *
 * This lives here rather than under /usage, where registration previously hid:
 * a consumer's first integration step should not be a billing URL.
 *
 * The URL is SSRF-checked (https only, no loopback or private ranges) at
 * registration and again at delivery, because a hostname can resolve
 * differently later.
 */
export const GET = handler(async (_request: NextRequest, scope) => {
  return listEndpoints(scope.tenantId);
}, 'webhooks');

export const POST = handler(
  async (request: NextRequest, scope) => {
    const body = (await request.json()) as {
      url?: string;
      secret?: string;
      eventTypes?: string[];
    };

    if (!body.url || !body.secret) {
      throw Object.assign(new Error('url and secret are required.'), {
        status: 400,
        code: 'validation',
      });
    }

    // A short secret is a weak HMAC key. Refuse it rather than shipping a
    // signature that is trivially forgeable.
    if (body.secret.length < 32) {
      throw Object.assign(new Error('secret must be at least 32 characters.'), {
        status: 400,
        code: 'validation',
      });
    }

    const check = isDeliverableUrl(body.url);
    if (!check.ok) {
      throw Object.assign(new Error(check.reason ?? 'That URL cannot be used.'), {
        status: 400,
        code: 'invalid_webhook_url',
      });
    }

    return registerEndpoint({
      tenantId: scope.tenantId,
      url: body.url,
      secret: body.secret,
      eventTypes: body.eventTypes ?? [],
    });
  },
  'webhooks',
  { write: true, successStatus: 201 }
);

/** Unsubscribing must be as easy as subscribing. */
export async function DELETE(request: NextRequest): Promise<Response> {
  return handler(
    async (req, scope) => {
      const id = req.nextUrl.searchParams.get('id');
      if (!id) {
        throw Object.assign(new Error('id is required.'), {
          status: 400,
          code: 'validation',
        });
      }

      const removed = await removeEndpoint(scope.tenantId, id);
      if (!removed) {
        throw Object.assign(new Error('Endpoint not found.'), {
          status: 404,
          code: 'not_found',
        });
      }

      return { removed: true };
    },
    'webhooks',
    { write: true }
  )(request);
}
