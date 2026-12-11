import { NextRequest } from 'next/server';
import {
  assertConversationSendable,
  clearUnread,
  emitOutboundEvent,
  findOutgoingByBody,
  getConversation,
  insertOutboundPlaceholder,
  listMessages,
  readCredential,
  recordUsage,
  settleOutbound,
} from '@relay/core';
import { resolve } from '@relay/adapters';
import { handler, requestId } from '@/lib/api-handler';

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
 * Only a transport-level failure is genuinely ambiguous: the platform may have
 * accepted the message even though we saw an error. A rejected credential or a
 * provider 4xx is definitive and must never be reconciled into a success.
 */
function isAmbiguous(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket|network|timed? ?out|abort|50\d\b/i.test(
    text
  );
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

      // A paused destination must not receive, whichever path asked. Checked
      // before the placeholder so a refused send leaves no queued row behind.
      await assertConversationSendable(scope, conversation.id);

      const idempotencyKey = req.headers.get('idempotency-key') ?? `auto_${requestId()}`;

      const placeholderId = await insertOutboundPlaceholder({
        conversationId: conversation.id,
        accountId: conversation.accountId,
        profileId: conversation.profileId,
        tenantId: scope.tenantId,
        body: text,
        idempotencyKey,
      });

      try {
        const credential = await readCredential(conversation.accountId);
        const adapter = resolve(conversation.platform);
        // Reply to the provider thread/channel, not the participant identity.
        // Slack's participant.handle is a user id; posting to it is
        // channel_not_found. The thread ref is the channel.
        const handle =
          conversation.platformThreadRef ||
          (conversation.participant['handle'] as string | undefined) ||
          conversation.id;

        const sent = await adapter.inbox!.send(
          {
            id: conversation.accountId,
            platform: conversation.platform as never,
            platformAccountRef: credential.accountRef ?? conversation.accountId,
          },
          { token: credential.token, accountRef: credential.accountRef },
          { ref: handle },
          { text },
          idempotencyKey
        );

        // Bind the provider ref to the row we created. Without this the row
        // stays "queued" forever and a polling caller never sees the truth.
        await settleOutbound({
          id: placeholderId,
          status: 'sent',
          platformMessageRef: sent.ref,
        });

        await recordUsage({
          tenantId: scope.tenantId,
          profileId: conversation.profileId,
          metric: 'messages_sent',
          quantity: 1,
          sourceRef: conversation.id,
        });

        await emitOutboundEvent({
          tenantId: scope.tenantId,
          profileId: conversation.profileId,
          accountId: conversation.accountId,
          conversationId: conversation.id,
          platform: conversation.platform,
          messageId: placeholderId,
          ref: sent.ref,
          text,
          status: 'sent',
        });

        return { id: placeholderId, status: 'sent', platformRef: sent.ref };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Send failed.';

        // Ambiguous: the platform may have accepted it. Reconcile — but never
        // treat our own placeholder as evidence of success.
        if (isAmbiguous(error)) {
          const existing = await findOutgoingByBody(conversation.id, text);
          if (existing && existing.id !== placeholderId) {
            await settleOutbound({ id: placeholderId, status: 'failed', error: message });
            return { id: existing.id, status: existing.status, reconciled: true };
          }
        }

        await settleOutbound({ id: placeholderId, status: 'failed', error: message });

        await emitOutboundEvent({
          tenantId: scope.tenantId,
          profileId: conversation.profileId,
          accountId: conversation.accountId,
          conversationId: conversation.id,
          platform: conversation.platform,
          messageId: placeholderId,
          ref: null,
          text,
          status: 'failed',
          error: message,
        });

        throw error;
      }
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
