'use server';

import { revalidatePath } from 'next/cache';
import {
  addImessageContact,
  connectImessage,
  disconnectImessage,
  ImessageError,
  probeImessageWebhook,
  sendImessageTest,
  setImessageContactEnabled,
} from '@relay/core';
import { requireSession } from '@/lib/session';
import type { ActionState } from './telegram-actions';

function describe(error: unknown): string {
  if (error instanceof ImessageError) return error.message;
  return error instanceof Error ? error.message : 'Request failed.';
}

/**
 * Connect iMessage.
 *
 * The webhook secret is supplied by the operator rather than generated here,
 * because the identical value has to be configured in the LoopMessage
 * dashboard. Relay stores only its hash.
 */
export async function connectImessageChannel(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  const session = await requireSession();

  const apiKey = String(formData.get('apiKey') ?? '').trim();
  const webhookSecret = String(formData.get('webhookSecret') ?? '').trim();
  const displayName = String(formData.get('displayName') ?? '').trim();

  if (!apiKey) return { error: 'Paste the LoopMessage API key.' };
  if (!webhookSecret) return { error: 'Paste the webhook secret you will also use in LoopMessage.' };

  try {
    await connectImessage(session.scope, {
      apiKey,
      webhookSecret,
      displayName: displayName || undefined,
    });

    revalidatePath('/channels');
    return {
      ok: true,
      message:
        'iMessage connected. Paste the webhook URL below into LoopMessage → Sandbox so inbound can arrive.',
    };
  } catch (error) {
    return { error: describe(error) };
  }
}

/**
 * Prove the provider can reach the webhook.
 *
 * Deliberately sends a wrong secret: a `403` is the pass, because it proves the
 * tunnel, route and connection id are all correct and only the secret can still
 * be wrong.
 */
export async function testImessageWebhook(connectionId: string): Promise<ActionState> {
  const session = await requireSession();

  try {
    const result = await probeImessageWebhook(session.scope, connectionId);
    revalidatePath('/channels');
    return {
      ok: result.reachable && result.status === 403,
      message: `${result.verdict} (HTTP ${result.status})`,
      error: result.reachable && result.status === 403 ? undefined : result.verdict,
    };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function disconnectImessageChannel(connectionId: string): Promise<ActionState> {
  const session = await requireSession();
  try {
    await disconnectImessage(session.scope, connectionId);
    revalidatePath('/channels');
    return { ok: true, message: 'Disconnected. The API key was deleted and contacts are paused.' };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function addImessageContactAction(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  const session = await requireSession();
  const connectionId = String(formData.get('connectionId') ?? '');
  const contact = String(formData.get('contact') ?? '').trim();

  if (!contact) return { error: 'Enter an email address or phone number.' };

  try {
    const saved = await addImessageContact(session.scope, connectionId, { contact });
    revalidatePath('/channels');
    return {
      ok: true,
      message: `${saved.contact} added and enabled. The sandbox requires it to be registered in LoopMessage first.`,
    };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function toggleImessageContact(
  connectionId: string,
  contactId: string,
  enabled: boolean
): Promise<ActionState> {
  const session = await requireSession();
  try {
    await setImessageContactEnabled(session.scope, connectionId, contactId, enabled);
    revalidatePath('/channels');
    return { ok: true, message: enabled ? 'Contact enabled.' : 'Contact paused.' };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function sendImessageTestAction(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  const session = await requireSession();

  const connectionId = String(formData.get('connectionId') ?? '');
  const contactId = String(formData.get('contactId') ?? '');
  const text = String(formData.get('text') ?? '').trim();

  if (!text) return { error: 'Enter a test message.' };

  try {
    const result = await sendImessageTest(session.scope, connectionId, contactId, { text });
    revalidatePath('/channels');
    return {
      ok: true,
      status: result.status,
      providerMessageId: result.providerMessageId,
      message: `Accepted by LoopMessage (${result.providerMessageId}). Delivery is not guaranteed until the provider confirms it.`,
    };
  } catch (error) {
    // The 24-hour window is the most common refusal; say so rather than
    // letting it read as a bug.
    return { error: describe(error) };
  }
}
