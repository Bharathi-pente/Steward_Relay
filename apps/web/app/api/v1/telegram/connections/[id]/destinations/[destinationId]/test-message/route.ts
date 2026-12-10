import { NextRequest } from 'next/server';
import { sendTestMessage, TelegramError } from '@relay/core';
import { handler, requestId } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Send a test message.
 *
 * `Idempotency-Key` is required in spirit: without one a retry is a new intent.
 * A 202 with status PENDING means a duplicate is still in flight.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; destinationId: string }> }
): Promise<Response> {
  const { id, destinationId } = await params;

  return handler(
    async (req, scope) => {
      const body = (await req.json()) as { text?: string };
      const text = (body.text ?? '').trim();

      if (!text) {
        throw Object.assign(new Error('text is required.'), {
          status: 400,
          code: 'INVALID_INPUT',
        });
      }

      // A caller without a key still gets safety: one is derived per request.
      const idempotencyKey = req.headers.get('idempotency-key') ?? `auto_${requestId()}`;

      try {
        const result = await sendTestMessage(scope, id, destinationId, {
          text,
          idempotencyKey,
        });

        if (result.replayed) {
          return Response.json({ data: result }, { status: 200 });
        }
        if (result.status === 'PENDING') {
          return Response.json({ data: result }, { status: 202 });
        }
        return result;
      } catch (error) {
        if (error instanceof TelegramError) {
          throw Object.assign(new Error(error.message), {
            status: error.status,
            code: error.code,
            details: error.details,
          });
        }
        throw error;
      }
    },
    'accounts',
    { write: true }
  )(request);
}
