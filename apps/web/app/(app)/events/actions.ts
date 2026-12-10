'use server';

import { revalidatePath } from 'next/cache';
import { claimForReplay, enqueue, QUEUE_NAMES } from '@relay/core';
import { requireSession } from '@/lib/session';

export interface ReplayResult {
  ok: boolean;
  replayed: number;
  message?: string;
}

/**
 * Replay dead letters.
 *
 * Bounded and ordered: a replayed burst must drip rather than flood an account
 * that has only just recovered.
 */
export async function replayDeadLetters(): Promise<ReplayResult> {
  const session = await requireSession();

  try {
    const released = await claimForReplay(session.scope, 10);

    for (const event of released) {
      await enqueue(QUEUE_NAMES.applyEvent, event.eventId);
    }

    revalidatePath('/events');
    return {
      ok: true,
      replayed: released.length,
      message:
        released.length === 0
          ? 'Nothing to replay — no open dead letters.'
          : `Re-enqueued ${released.length} event${released.length === 1 ? '' : 's'}.`,
    };
  } catch (error) {
    return {
      ok: false,
      replayed: 0,
      message: error instanceof Error ? error.message : 'Replay failed.',
    };
  }
}
