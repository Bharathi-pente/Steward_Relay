import { NextRequest } from 'next/server';
import { resetDiscoveryCode, TelegramError } from '@relay/core';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Issue a fresh code, for connecting an additional chat. */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;

  return handler(
    async (_req, scope) => {
      try {
        return await resetDiscoveryCode(scope, id);
      } catch (error) {
        if (error instanceof TelegramError) {
          throw Object.assign(new Error(error.message), {
            status: error.status,
            code: error.code,
          });
        }
        throw error;
      }
    },
    'accounts',
    { write: true }
  )(request);
}
