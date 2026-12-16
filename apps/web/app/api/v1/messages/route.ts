import { NextRequest } from 'next/server';
import {
  createWhatsAppOutboundMessage,
  getAccount,
  getConversation,
  hashRequest,
  lookup,
  readCredential,
  store,
  upsertConversation,
  whatsappConfigured,
  type Conversation,
} from '@relay/core';
import {
  AuthExpired,
  PlatformLimitation,
  ProviderUnavailable,
  ValidationFailed,
  resolve,
} from '@relay/adapters';
import { handler, idempotencyKey, requestId } from '@/lib/api-handler';
import { sendConversationMessage } from '@/lib/send-message';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface SendBody {
  accountId?: string;
  conversationId?: string;
  recipientId?: string;
  text?: string;
  type?: 'text' | 'template' | 'image' | 'video' | 'audio' | 'document' | 'interactive';
  template?: { name: string; language: string; components?: unknown[] };
  media?: { id?: string; link?: string; caption?: string; filename?: string };
  interactive?: Record<string, unknown>;
  replyTo?: string;
}

function invalid(message: string, status = 400, code = 'validation'): Error {
  return Object.assign(new Error(message), { status, code });
}

/** Provider failures keep their meaning instead of collapsing into a 500. */
function providerFailure(error: unknown): Error {
  if (error instanceof AuthExpired) {
    return invalid('The Bluesky session expired. Reconnect the account.', 401, 'auth_expired');
  }
  if (error instanceof PlatformLimitation) {
    return invalid(error.message, 403, 'platform_limitation');
  }
  if (error instanceof ValidationFailed) {
    return invalid(error.message, 400, 'validation');
  }
  if (error instanceof ProviderUnavailable) {
    return invalid(error.message, 502, 'provider_unavailable');
  }
  return error instanceof Error ? error : new Error('Send failed.');
}

/**
 * Unified send.
 *
 * Reply to an existing Relay conversation, or — for Bluesky in V1 — address a
 * recipient DID/handle and let the adapter get or create the provider
 * conversation. Relay still owns tenant scoping and credentials.
 */
export const POST = handler(
  async (request: NextRequest, scope) => {
    let body: SendBody;
    try {
      body = (await request.json()) as SendBody;
    } catch {
      throw invalid('A JSON body is required.');
    }

    const accountId = String(body.accountId ?? '').trim();
    const text = String(body.text ?? '').trim();
    const conversationId = body.conversationId ? String(body.conversationId).trim() : null;
    const recipientId = body.recipientId ? String(body.recipientId).trim() : null;

    if (!accountId) throw invalid('accountId is required.');
    if (!conversationId && !recipientId) {
      throw invalid('Provide conversationId or recipientId.');
    }

    const account = await getAccount(scope, accountId);
    if (account.status !== 'active') {
      throw invalid(
        'This account is not active. Reconnect it in Channels before sending.',
        409,
        'not_connected'
      );
    }

    if (account.platform === 'whatsapp') {
      if (!whatsappConfigured()) {
        throw invalid(
          'WhatsApp is not configured. Add the Meta app configuration in .env first.',
          409,
          'whatsapp_not_configured'
        );
      }
      const type = body.type ?? (body.template ? 'template' : 'text');
      try {
        const created = await createWhatsAppOutboundMessage({
          scope,
          accountId: account.id,
          conversationId: conversationId ?? undefined,
          recipientId: recipientId ?? undefined,
          payload: {
            type,
            text: body.text,
            template: body.template,
            media: body.media,
            interactive: body.interactive,
            replyTo: body.replyTo,
          },
          idempotencyKey: idempotencyKey(request) ?? `auto_${requestId()}`,
        });
        return Response.json(
          {
            data: {
              id: created.messageId,
              platform: 'whatsapp',
              conversationId: created.conversationId,
              direction: 'outbound',
              status: created.status,
              jobId: created.jobId,
              duplicate: created.duplicate ?? false,
            },
          },
          { status: 202 }
        );
      } catch (error) {
        if (error instanceof Error && typeof (error as { status?: number }).status === 'number') {
          throw error;
        }
        throw providerFailure(error);
      }
    }

    if (!text) throw invalid('Message text is required.');

    let conversation: Conversation;

    if (conversationId) {
      conversation = await getConversation(scope, conversationId);
      if (conversation.accountId !== account.id) {
        throw invalid('That conversation does not belong to this account.', 403, 'forbidden');
      }
    } else {
      if (account.platform !== 'bluesky') {
        throw invalid('recipientId is supported for Bluesky in V1. Use conversationId.');
      }

      const messaging = Boolean(
        (account.capabilities as { inbox?: boolean } | undefined)?.inbox
      );
      if (!messaging) {
        throw invalid(
          'Direct messages are disabled for this Bluesky account. Reconnect with a DM-enabled app password.',
          409,
          'destination_disabled'
        );
      }

      if (text.length > 10_000) {
        throw invalid('Bluesky allows 10000 characters per message.');
      }

      const adapter = resolve('bluesky');
      if (!adapter.inbox?.startConversation) {
        throw invalid('This connector cannot start conversations.', 501, 'not_implemented');
      }

      const credential = await readCredential(account.id);

      let providerConversation;
      try {
        providerConversation = await adapter.inbox.startConversation(
          {
            id: account.id,
            platform: 'bluesky',
            platformAccountRef: account.platformAccountRef,
            displayName: account.displayName ?? undefined,
          },
          {
            token: credential.token,
            refreshToken: credential.refreshToken,
            accountRef: credential.accountRef,
            expiresAt: credential.expiresAt,
            extra: credential.extra,
          },
          {
            platformUserRef: recipientId ?? undefined,
            handle: recipientId ?? undefined,
          }
        );
      } catch (error) {
        throw providerFailure(error);
      }

      const id = await upsertConversation({
        accountId: account.id,
        profileId: account.profileId,
        tenantId: scope.tenantId,
        platform: 'bluesky',
        platformThreadRef: providerConversation.ref,
        participant: (providerConversation.participant ?? {}) as Record<string, unknown>,
        lastMessageAt: new Date().toISOString(),
      });

      conversation = await getConversation(scope, id);
    }

    const providedKey = idempotencyKey(request);
    const key = providedKey ?? `auto_${requestId()}`;
    const scopeKey = `messages-api:${scope.tenantId}`;

    if (providedKey) {
      const replay = await lookup(scopeKey, providedKey);
      if (replay.replayed && replay.response) return replay.response.body;
    }

    let sent;
    try {
      sent = await sendConversationMessage({
        scope,
        conversation,
        text,
        idempotencyKey: key,
      });
    } catch (error) {
      throw providerFailure(error);
    }

    const result = {
      id: sent.id,
      platform: conversation.platform,
      conversationId: conversation.id,
      direction: 'outbound',
      status: sent.status,
      platformRef: sent.platformRef,
      reconciled: sent.reconciled,
    };

    if (providedKey) {
      await store(scopeKey, providedKey, hashRequest(body), {
        statusCode: 201,
        body: result,
        resourceId: sent.id,
      });
    }

    return result;
  },
  'messages',
  { write: true, successStatus: 201 }
);
