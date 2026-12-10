import { NextRequest } from 'next/server';
import {
  addDestination,
  listDestinations,
  sendTestMessage,
  setDestinationEnabled,
  TelegramError,
} from '@relay/core';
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

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;
  return handler(async (_req, scope) => {
    try {
      return await listDestinations(scope, id);
    } catch (error) {
      throw toHttp(error);
    }
  }, 'accounts')(request);
}

/** Resolve a chat through Telegram. It is stored DISABLED until enabled. */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;
  return handler(
    async (req, scope) => {
      const body = (await req.json()) as { chatId?: string; destinationId?: string; enabled?: boolean };

      try {
        // Enabling is a separate explicit act, never implied by discovery.
        if (body.destinationId !== undefined && body.enabled !== undefined) {
          return await setDestinationEnabled(scope, id, body.destinationId, body.enabled);
        }

        if (!body.chatId) {
          throw Object.assign(new Error('chatId is required.'), {
            status: 400,
            code: 'INVALID_INPUT',
          });
        }

        return await addDestination(scope, id, { chatId: body.chatId });
      } catch (error) {
        throw toHttp(error);
      }
    },
    'accounts',
    { write: true, successStatus: 201 }
  )(request);
}

export { sendTestMessage };
