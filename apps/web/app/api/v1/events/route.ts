import { NextRequest } from 'next/server';
import { claimForReplay, enqueue, listDeadLetters, openDeadLetterCount, QUEUE_NAMES } from '@relay/core';
import { handler } from '@/lib/api-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The dead-letter log, plus the count that should page someone. */
export const GET = handler(async (_request, scope) => {
  const [letters, open] = await Promise.all([
    listDeadLetters(scope, 100),
    openDeadLetterCount(scope),
  ]);
  return { open, deadLetters: letters };
}, 'webhooks');

/**
 * Replay is bounded and ordered on purpose: a replayed burst must drip rather
 * than flood an account that has only just recovered.
 */
export const POST = handler(
  async (request: NextRequest, scope) => {
    const body = (await request.json().catch(() => ({}))) as { limit?: number };
    const limit = Math.min(Math.max(Number(body.limit ?? 10), 1), 50);

    const released = await claimForReplay(scope, limit);

    // Re-enqueue through the queue, never inline.
    for (const event of released) {
      await enqueue(QUEUE_NAMES.applyEvent, event.eventId);
    }

    return { replayed: released.length, eventIds: released.map((r) => r.eventId) };
  },
  'webhooks',
  { write: true }
);
