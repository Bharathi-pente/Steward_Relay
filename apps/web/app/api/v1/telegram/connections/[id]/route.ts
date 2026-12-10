import { NextRequest } from 'next/server';
import {
  disableWebhook,
  disconnectTelegram,
  enableWebhook,
  getTelegramConnection,
  TelegramError,
  verifyTelegramConnection,
  webhookStatus,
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

/** GET returns the safe connection detail. */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;
  return handler(async (_req, scope) => {
    try {
      return getTelegramConnection(scope, id);
    } catch (error) {
      throw toHttp(error);
    }
  }, 'accounts')(request);
}

/**
 * Sub-actions on a connection, selected by `?action=`.
 *
 * Kept as one route because every action shares the same ownership check and
 * error mapping; splitting them would duplicate both.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;
  const action = request.nextUrl.searchParams.get('action') ?? 'verify';

  return handler(
    async (req, scope) => {
      try {
        switch (action) {
          case 'verify':
            return await verifyTelegramConnection(scope, id);

          case 'reconnect': {
            const body = (await req.json()) as { botToken?: string };
            if (!body.botToken) {
              throw Object.assign(new Error('botToken is required.'), {
                status: 400,
                code: 'INVALID_INPUT',
              });
            }
            // A reconnect re-validates and re-seals the same bot's token.
            const { reconnectTelegram } = await import('@relay/core');
            return await reconnectTelegram(scope, id, body.botToken);
          }

          case 'webhook-enable':
            return await enableWebhook(scope, id);

          case 'webhook-disable':
            await disableWebhook(scope, id);
            return { webhookStatus: 'NOT_CONFIGURED' };

          case 'webhook-status':
            return await webhookStatus(scope, id);

          default:
            throw Object.assign(new Error(`Unknown action "${action}".`), {
              status: 400,
              code: 'INVALID_INPUT',
            });
        }
      } catch (error) {
        throw toHttp(error);
      }
    },
    'accounts',
    { write: true }
  )(request);
}

/** Local disconnect. Remote webhook cleanup only happens when asked for. */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;
  const removeWebhook = request.nextUrl.searchParams.get('removeWebhook') === 'true';

  return handler(
    async (_req, scope) => {
      try {
        await disconnectTelegram(scope, id, { removeWebhook });
        return { status: 'DISCONNECTED', webhookRemoved: removeWebhook };
      } catch (error) {
        throw toHttp(error);
      }
    },
    'accounts',
    { write: true }
  )(request);
}
