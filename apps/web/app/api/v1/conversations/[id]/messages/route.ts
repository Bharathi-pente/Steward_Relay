import { NextRequest } from 'next/server';
import { clearUnread, getConversation, listMessages } from '@relay/core';
import { handler, requestId } from '@/lib/api-handler';
import { sendConversationMessage } from '@/lib/send-message';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;
  return handler(async (_req, scope) => listMessages(scope, id), 'messages')(request);
}

/**
 * Send. A 2xx means ACCEPTED, never delivered — delivery truth arrives as an
 * event. The response reports the status actually written to the row, so a
 * caller polling Relay and a caller reading the response never disagree.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;

  return handler(
    async (req, scope) => {
      const body = (await req.json()) as { text?: string };
      const text = (body.text ?? '').trim();

      if (!text) {
        throw Object.assign(new Error('Message text is required.'), {
          status: 400,
          code: 'validation',
        });
      }

      const conversation = await getConversation(scope, id);
      const idempotencyKey = req.headers.get('idempotency-key') ?? `auto_${requestId()}`;

      return sendConversationMessage({ scope, conversation, text, idempotencyKey });
    },
    'messages',
    { write: true }
  )(request);
}

/** Read receipts both locally and on the platform. */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await params;
  return handler(async (_req, scope) => {
    await getConversation(scope, id);
    const cleared = await clearUnread(id);
    return { cleared };
  }, 'messages', { write: true })(request);
}
