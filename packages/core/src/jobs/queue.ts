import { Queue, QueueEvents, type JobsOptions } from 'bullmq';
import { config } from '../config';

/**
 * The queue is a POINTER, not a payload.
 *
 * Durable state lives in Postgres; a job carries only ids. That is what makes a
 * Redis wipe survivable — the worker can always fall back to the unapplied rows.
 *
 * One queue per class of work, because they fail differently and need different
 * retry policies. A single queue would force one policy on all of them.
 */

export const QUEUE_NAMES = {
  applyEvent: 'events.apply',
  dispatchPost: 'posts.dispatch',
  sendMessage: 'messages.send',
  deliverOutbound: 'fanout.deliver',
  syncInbox: 'sync.backfill',
  syncAnalytics: 'sync.analytics',
  housekeeping: 'housekeeping',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/** Per-class retry policy, straight from the runtime design. */
export const QUEUE_POLICY: Record<QueueName, JobsOptions> = {
  'events.apply': { attempts: 5, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: 1_000 },
  'messages.send': { attempts: 3, backoff: { type: 'exponential', delay: 1_000 }, removeOnComplete: 1_000 },
  'posts.dispatch': { attempts: 5, backoff: { type: 'exponential', delay: 2_000 }, removeOnComplete: 1_000 },
  'fanout.deliver': { attempts: 7, backoff: { type: 'exponential', delay: 10_000 }, removeOnComplete: 1_000 },
  'sync.backfill': { attempts: 3, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: 100 },
  'sync.analytics': { attempts: 5, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: 100 },
  housekeeping: { attempts: 1, removeOnComplete: 50 },
};

const connection = { url: config.REDIS_URL };

declare global {
  // eslint-disable-next-line no-var
  var __relayQueues: Map<QueueName, Queue> | undefined;
}

function queueMap(): Map<QueueName, Queue> {
  if (globalThis.__relayQueues) return globalThis.__relayQueues;

  const map = new Map<QueueName, Queue>();
  for (const name of Object.values(QUEUE_NAMES)) {
    map.set(name, new Queue(name, { connection, defaultJobOptions: QUEUE_POLICY[name] }));
  }
  globalThis.__relayQueues = map;
  return map;
}

export function getQueue(name: QueueName): Queue {
  const queue = queueMap().get(name);
  if (!queue) throw new Error(`Unknown queue ${name}`);
  return queue;
}

/**
 * Enqueue by id only. `jobId` is derived from the id so a redelivery cannot
 * create a second job for the same event.
 *
 * BullMQ refuses a colon in a custom job id, so the queue name is joined with a
 * dash rather than the usual `queue:id` form.
 */
export async function enqueue(
  name: QueueName,
  id: string,
  payload: Record<string, unknown> = {},
  options: { retry?: boolean } = {}
): Promise<void> {
  const safe = id.replace(/[^A-Za-z0-9_-]/g, '_');
  // A normal enqueue is deduped by the resource id. A sweep retry must NOT reuse
  // that id: BullMQ keeps the completed/failed job, so `add` would be a no-op
  // and the retry would never run.
  const jobId = options.retry
    ? `${name}-${safe}-retry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    : `${name}-${safe}`;

  await getQueue(name).add(name, { id, ...payload }, { jobId });
}

/** A small shim over the BullMQ queue, so callers never import BullMQ. */
export interface EventQueue {
  enqueue(event: { id: string }): Promise<void>;
}

export class RedisEventQueue implements EventQueue {
  async enqueue(event: { id: string }): Promise<void> {
    await enqueue(QUEUE_NAMES.applyEvent, event.id);
  }
}

export const eventQueue: EventQueue = new RedisEventQueue();

export async function queueHealth(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [name, queue] of queueMap()) {
    out[name] = await queue.count();
  }
  return out;
}

export async function closeQueues(): Promise<void> {
  for (const queue of queueMap().values()) await queue.close();
}

export { QueueEvents };
