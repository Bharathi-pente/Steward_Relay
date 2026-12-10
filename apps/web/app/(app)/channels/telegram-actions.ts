'use server';

import { revalidatePath } from 'next/cache';
import {
  addDestination,
  connectTelegram,
  disconnectTelegram,
  discoverChats,
  enableWebhook,
  reconnectTelegram,
  resetDiscoveryCode,
  setDestinationEnabled,
  sendTestMessage,
  TelegramError,
  verifyTelegramConnection,
  type DiscoveryState,
} from '@relay/core';
import { requireSession } from '@/lib/session';

export interface ActionState {
  ok?: boolean;
  message?: string;
  error?: string;
  /** Present only for the send result; never a credential. */
  providerMessageId?: string;
  status?: string;
}

function describe(error: unknown): string {
  if (error instanceof TelegramError) return error.message;
  return error instanceof Error ? error.message : 'Request failed.';
}

/**
 * Connect a bot.
 *
 * The token is read from the form, passed straight to the connector, and never
 * written to a cookie, a log or the page again.
 */
export async function connectBot(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const session = await requireSession();

  const botToken = String(formData.get('botToken') ?? '').trim();
  const displayName = String(formData.get('displayName') ?? '').trim();

  if (!botToken) return { error: 'Paste the bot token from BotFather.' };

  try {
    const connection = await connectTelegram(session.scope, {
      botToken,
      displayName: displayName || undefined,
    });

    revalidatePath('/channels');
    return {
      ok: true,
      message: `Connected @${connection.botUsername}. The token is stored encrypted and will never be shown again.`,
    };
  } catch (error) {
    // A bot id is globally unique, so the useful next step is reconnecting the
    // existing connection rather than connecting a second one. Say which card.
    if (error instanceof TelegramError && error.code === 'BOT_ALREADY_REGISTERED') {
      return {
        error:
          'This bot is already registered in this workspace. Use Reconnect on its card below to supply a fresh token.',
      };
    }

    return { error: describe(error) };
  }
}

/**
 * Replace the token on an existing connection.
 *
 * The token must belong to the same bot: a different bot is a new connection,
 * not a rotation. Reconnecting also clears the disconnected state, so a bot
 * becomes usable again without losing its chats.
 */
export async function reconnectBot(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  const session = await requireSession();

  const connectionId = String(formData.get('connectionId') ?? '');
  const botToken = String(formData.get('botToken') ?? '').trim();

  if (!connectionId) return { error: 'Missing connection.' };
  if (!botToken) return { error: 'Paste the bot token from BotFather.' };

  try {
    const connection = await reconnectTelegram(session.scope, connectionId, botToken);

    revalidatePath('/channels');
    return {
      ok: true,
      message: `Reconnected @${connection.botUsername}. The new token is stored encrypted.`,
    };
  } catch (error) {
    return { error: describe(error) };
  }
}

/**
 * Poll discovery.
 *
 * Called every few seconds by the card. It advances the getUpdates cursor, so
 * it is an action rather than a read.
 */
export async function pollDiscovery(connectionId: string): Promise<
  { ok: true; state: DiscoveryState } | { ok: false; error: string }
> {
  const session = await requireSession();
  try {
    const state = await discoverChats(session.scope, connectionId);
    // Only revalidate once something actually connected, so the poll does not
    // churn the page on every tick.
    if (state.connected) revalidatePath('/channels');
    return { ok: true, state };
  } catch (error) {
    return { ok: false, error: describe(error) };
  }
}

export async function newDiscoveryCode(
  connectionId: string
): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  try {
    await resetDiscoveryCode(session.scope, connectionId);
    revalidatePath('/channels');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: describe(error) };
  }
}

export async function verifyConnection(connectionId: string): Promise<ActionState> {
  const session = await requireSession();
  try {
    const result = await verifyTelegramConnection(session.scope, connectionId);
    revalidatePath('/channels');
    return { ok: true, message: `Verified @${result.botUsername}.` };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function addChat(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  const session = await requireSession();
  const connectionId = String(formData.get('connectionId') ?? '');
  const chatId = String(formData.get('chatId') ?? '').trim();

  if (!connectionId || !chatId) return { error: 'A chat id is required.' };

  try {
    const destination = await addDestination(session.scope, connectionId, { chatId });
    revalidatePath('/channels');
    return {
      ok: true,
      message: `${destination.title ?? destination.chatId} found (${destination.chatType}). It is disabled until you enable it.`,
    };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function toggleDestination(
  connectionId: string,
  destinationId: string,
  enabled: boolean
): Promise<ActionState> {
  const session = await requireSession();
  try {
    await setDestinationEnabled(session.scope, connectionId, destinationId, enabled);
    revalidatePath('/channels');
    return { ok: true, message: enabled ? 'Destination enabled.' : 'Destination disabled.' };
  } catch (error) {
    return { error: describe(error) };
  }
}

/** Sends with an explicit idempotency key so a retry cannot double-send. */
export async function sendTest(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  const session = await requireSession();
  const connectionId = String(formData.get('connectionId') ?? '');
  const destinationId = String(formData.get('destinationId') ?? '');
  const text = String(formData.get('text') ?? '').trim();

  if (!text) return { error: 'Enter a test message.' };

  try {
    const result = await sendTestMessage(session.scope, connectionId, destinationId, {
      text,
      // One key per attempt; a manual retry is a deliberate new intent.
      idempotencyKey: `ui-${destinationId}-${Date.now()}`,
    });

    revalidatePath('/channels');
    return {
      ok: true,
      status: result.status,
      providerMessageId: result.providerMessageId,
      message:
        result.status === 'SENT'
          ? `Telegram accepted it (message ${result.providerMessageId}). Check the chat.`
          : `Status ${result.status} — verify in the chat before retrying.`,
    };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function enableRelayWebhook(connectionId: string): Promise<ActionState> {
  const session = await requireSession();
  try {
    const result = await enableWebhook(session.scope, connectionId);
    revalidatePath('/channels');
    return { ok: true, message: `Webhook registered at ${result.url}` };
  } catch (error) {
    return { error: describe(error) };
  }
}

export async function disconnect(connectionId: string): Promise<ActionState> {
  const session = await requireSession();
  try {
    await disconnectTelegram(session.scope, connectionId, { removeWebhook: false });
    revalidatePath('/channels');
    return {
      ok: true,
      message:
        'Disconnected locally. The bot token still exists in Telegram — revoke it in BotFather if needed.',
    };
  } catch (error) {
    return { error: describe(error) };
  }
}
