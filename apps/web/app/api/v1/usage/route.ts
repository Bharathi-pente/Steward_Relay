import { NextRequest } from 'next/server';
import {
  fanOut,
  listEndpoints,
  profileUsage,
  registerEndpoint,
} from '@relay/core';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handler(async (_request, scope) => {
  // Usage is read from our own tables so a customer's share is a lookup.
  const usage = await profileUsage(scope.tenantId);
  return { usage };
}, 'billing');


/** Registrations are SSRF-checked before anything is stored. */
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

    return registerEndpoint({
      tenantId: scope.tenantId,
      url: body.url,
      secret: body.secret,
      eventTypes: body.eventTypes ?? [],
    });
  },
  'webhooks',
  { write: true }
);
