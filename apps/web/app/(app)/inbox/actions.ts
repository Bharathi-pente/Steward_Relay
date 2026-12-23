'use server';

import { revalidatePath } from 'next/cache';
import {
  assertConversationSendable,
  clearUnread,
  createWhatsAppOutboundMessage,
  getConversation,
  readCredential,
  whatsappConfigured,
} from '@relay/core';
import { resolve } from '@relay/adapters';
import { sendConversationMessage } from '@/lib/send-message';
import { requireSession } from '@/lib/session';

export interface SendResult {
  ok: boolean;
  message?: string;
  status?: string;
}

/**
 * Send a reply.
 *
 * A successful call here means the provider accepted it — not that the contact
 * read it. Delivery truth, when the platform emits it, updates the row in
 * place.
 *
 * A provider 5xx or a dropped connection is ambiguous — the platform may have
 * accepted it — so we reconcile by reading the thread before surfacing an
 * error. Anything else is reported as the failure it is.
 */
export async function sendReply(
  conversationId: string,
  formData: FormData
): Promise<SendResult> {
  const text = String(formData.get('text') ?? '').trim();
  const session = await requireSession();

  try {
    const conversation = await getConversation(session.scope, conversationId);

    // The Inbox must obey the same pause as the API: one flag, one meaning.
    await assertConversationSendable(session.scope, conversation.id);

    // One idempotency key per logical reply.
    const key = `ui_${conversationId}_${Date.now()}`;

    if (conversation.platform === 'whatsapp') {
      if (!whatsappConfigured()) {
        return {
          ok: false,
          message: 'WhatsApp is not configured. Add the Meta app configuration first.',
        };
      }
      const selectedTemplate = String(formData.get('template') ?? '');
      const [selectedName = '', selectedLanguage = ''] = selectedTemplate.split('|');
      const templateName = String(formData.get('templateName') ?? selectedName).trim();
      const templateLanguage = String(formData.get('templateLanguage') ?? selectedLanguage).trim();
      if (!text && !templateName) {
        return { ok: false, message: 'Message text is required.' };
      }
      try {
        const created = await createWhatsAppOutboundMessage({
          scope: session.scope,
          accountId: conversation.accountId,
          conversationId,
          payload: templateName
            ? {
                type: 'template',
                template: { name: templateName, language: templateLanguage },
              }
            : { type: 'text', text },
          idempotencyKey: key,
        });
        revalidatePath('/inbox');
        return {
          ok: true,
          status: created.status,
          message: 'Queued for WhatsApp. Delivery updates arrive as webhook events.',
        };
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? error.message : 'Send failed.',
        };
      }
    }

    if (!text) return { ok: false, message: 'Message text is required.' };

    try {
      const outcome = await sendConversationMessage({
        scope: session.scope,
        conversation,
        text,
        idempotencyKey: key,
      });
      revalidatePath('/inbox');
      return {
        ok: true,
        status: outcome.status,
        message: outcome.reconciled
          ? 'The provider accepted this reply after a timeout; the message was reconciled.'
          : undefined,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Send failed.';
      revalidatePath('/inbox');
      return { ok: false, message };
    }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'Send failed.',
    };
  }
}

/** Marking read clears the badge locally and, where supported, on the platform. */
export async function markRead(conversationId: string): Promise<void> {
  const session = await requireSession();
  const conversation = await getConversation(session.scope, conversationId);

  await clearUnread(conversationId);

  try {
    const credential = await readCredential(conversation.accountId);
    const adapter = resolve(conversation.platform);
    const handle =
      conversation.platformThreadRef ||
      (conversation.participant as { handle?: string }).handle ||
      conversationId;

    await adapter.inbox!.markRead?.(
      {
        id: conversation.accountId,
        platform: conversation.platform as never,
        platformAccountRef: credential.accountRef ?? conversation.accountId,
      },
      { token: credential.token, accountRef: credential.accountRef },
      { ref: handle }
    );
  } catch {
    // Mark-read is best effort; the local badge still clears.
  }

  revalidatePath('/inbox');
}
