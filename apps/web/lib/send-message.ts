import {
  assertConversationSendable,
  emitOutboundEvent,
  findOutgoingByBody,
  insertOutboundPlaceholder,
  readCredential,
  recordUsage,
  settleOutbound,
  type Conversation,
  type Scope,
} from '@relay/core';
import { resolve } from '@relay/adapters';

export interface SendResult {
  id: string;
  status: string;
  platformRef?: string;
  reconciled?: boolean;
}

/**
 * Only a transport-level failure is genuinely ambiguous: the platform may have
 * accepted the message even though we saw an error. A rejected credential or a
 * provider 4xx is definitive and must never be reconciled into a success.
 */
export function isAmbiguousSend(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket|network|timed? ?out|abort|50\d\b/i.test(
    text
  );
}

/** One send path shared by the reply route, the Inbox API, and the messages API. */
export async function sendConversationMessage(input: {
  scope: Scope;
  conversation: Conversation;
  text: string;
  idempotencyKey: string;
}): Promise<SendResult> {
  const { scope, conversation, text } = input;

  // A paused destination must not receive, whichever path asked. Checked before
  // the placeholder so a refused send leaves no queued row behind.
  await assertConversationSendable(scope, conversation.id);

  const placeholderId = await insertOutboundPlaceholder({
    conversationId: conversation.id,
    accountId: conversation.accountId,
    profileId: conversation.profileId,
    tenantId: scope.tenantId,
    body: text,
    idempotencyKey: input.idempotencyKey,
  });

  try {
    const credential = await readCredential(conversation.accountId);
    const adapter = resolve(conversation.platform);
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
      {
        token: credential.token,
        refreshToken: credential.refreshToken,
        accountRef: credential.accountRef,
        expiresAt: credential.expiresAt,
        extra: credential.extra,
      },
      { ref: handle },
      { text },
      input.idempotencyKey
    );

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

    if (isAmbiguousSend(error)) {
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
}
