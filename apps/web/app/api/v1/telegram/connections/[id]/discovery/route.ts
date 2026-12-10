import { NextRequest } from 'next/server';
import { discoverChats, TelegramError } from '@relay/core';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function toHttp(error: unknown): Error {
  if (error instanceof TelegramError) {
    return Object.assign(new Error(error.message), {
      status: error.status,
      code: error.code,
      details: error.details,
    });
  }
  return error as Error;
}

/**
 * Poll discovery state.
 *
 * POST rather than GET because a poll advances the stored getUpdates cursor —
 * it has an effect, so it is not a safe read.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;

  return handler(
    async (_req, scope) => {
      try {
        return await discoverChats(scope, id);
      } catch (error) {
        throw toHttp(error);
      }
    },
    'accounts',
    { write: true }
  )(request);
}
