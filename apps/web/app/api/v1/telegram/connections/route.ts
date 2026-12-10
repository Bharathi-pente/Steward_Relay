import { NextRequest } from 'next/server';
import {
  addDestination,
  connectTelegram,
  getTelegramConnection,
  listDestinations,
  listTelegramConnections,
  setDestinationEnabled,
  TelegramError,
} from '@relay/core';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Telegram connections.
 *
 * The bot token arrives once, in the body, and is never returned. Everything in
 * the response is the safe projection.
 */
export const POST = handler(
  async (request: NextRequest, scope) => {
    const body = (await request.json()) as { botToken?: string; displayName?: string };

    if (!body.botToken) {
      throw Object.assign(new Error('botToken is required.'), {
        status: 400,
        code: 'INVALID_INPUT',
      });
    }

    try {
      return await connectTelegram(scope, {
        botToken: body.botToken,
        displayName: body.displayName,
      });
    } catch (error) {
      throw toHttp(error);
    }
  },
  'accounts',
  { write: true, successStatus: 201 }
);

export const GET = handler(async (request: NextRequest, scope) => {
  const id = request.nextUrl.searchParams.get('id');

  try {
    if (id) return getTelegramConnection(scope, id);
    return listTelegramConnections(scope);
  } catch (error) {
    throw toHttp(error);
  }
}, 'accounts');

/** Maps a connector error onto the documented HTTP contract. */
export function toHttp(error: unknown): Error {
  if (error instanceof TelegramError) {
    return Object.assign(new Error(error.message), {
      status: error.status,
      code: error.code,
      details: error.details,
    });
  }
  return error as Error;
}

export { addDestination, listDestinations, setDestinationEnabled };
