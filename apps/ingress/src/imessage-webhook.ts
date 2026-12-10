import { acceptImessageEvent, ImessageError } from '@relay/core';

/**
 * LoopMessage webhook.
 *
 * The provider authenticates with the value the operator configured in its
 * dashboard, sent verbatim as `Authorization`. There is no body signature, so
 * that shared secret is the whole check.
 *
 * Path carries the connection id, never the secret: one secret must not
 * authenticate another connection's traffic.
 */
export async function handleImessageWebhook(
  connectionId: string,
  authorization: string | undefined,
  body: unknown
): Promise<{ status: number; body: unknown }> {
  try {
    const result = await acceptImessageEvent(connectionId, authorization, body);
    return { status: 200, body: { ok: true, duplicate: result.duplicate } };
  } catch (error) {
    if (error instanceof ImessageError) {
      // 403/404 stay vague on purpose: never confirm which part was wrong.
      return { status: error.status, body: { ok: false } };
    }

    // A failure must not be acknowledged, or the provider stops retrying.
    console.error('[imessage-webhook] processing failed');
    return { status: 500, body: { ok: false } };
  }
}
