import { acceptTelegramUpdate, TelegramError } from '@relay/core';

/**
 * Per-connection Telegram webhook.
 *
 * The path carries the connection id, never the bot token. The secret arrives
 * in `X-Telegram-Bot-Api-Secret-Token` and is checked against that connection's
 * stored hash — there is no global Telegram secret in this flow, because one
 * bot's secret must not authenticate another's updates.
 *
 * Order matters: verify, insert durably, then answer 200. A non-2xx tells
 * Telegram to retry, which is exactly what we want if the insert failed.
 */
export async function handleTelegramWebhook(
  connectionId: string,
  secret: string | undefined,
  body: unknown
): Promise<{ status: number; body: unknown }> {
  try {
    const result = await acceptTelegramUpdate(connectionId, secret, body);
    return { status: 200, body: { ok: true, duplicate: result.duplicate } };
  } catch (error) {
    if (error instanceof TelegramError) {
      // 403/404 are deliberately vague: never confirm which part was wrong.
      return {
        status: error.status === 403 ? 403 : error.status,
        body: { ok: false },
      };
    }

    // A database failure must not be acknowledged, or Telegram stops retrying.
    console.error('[telegram-webhook] processing failed');
    return { status: 500, body: { ok: false } };
  }
}
