import { Worker, type Job } from 'bullmq';
import { config } from '../config';
import { QUEUE_NAMES, type QueueName } from './queue';

/**
 * Workers register a handler per queue class. The per-class retry policy lives
 * in the queue definition; the handler only has to be idempotent.
 *
 * Idempotency is contractual, not aspirational — it is why every domain write
 * is an upsert. At-least-once delivery means a handler WILL run twice.
 */

export type JobHandler = (payload: Record<string, unknown>, attempts: number) => Promise<void>;

const handlers = new Map<QueueName, JobHandler>();

export function registerHandler(name: QueueName, handler: JobHandler): void {
  handlers.set(name, handler);
}

const workers: Worker[] = [];

export function startWorkers(): Worker[] {
  for (const name of Object.values(QUEUE_NAMES)) {
    const handler = handlers.get(name);
    if (!handler) continue;

    const worker = new Worker(
      name,
      async (job: Job) => {
        await handler(job.data as Record<string, unknown>, job.attemptsMade + 1);
      },
      {
        connection: { url: config.REDIS_URL },
        concurrency: config.WORKER_CONCURRENCY,
        // Video/Reel uploads can legitimately run for minutes. Give post
        // dispatch jobs a much longer lock/stalled window so BullMQ does not
        // consider a live upload stalled and re-deliver it.
        ...(name === QUEUE_NAMES.dispatchPost
          ? { lockDuration: 10 * 60_000, stalledInterval: 60_000 }
          : {}),
      }
    );

    worker.on('failed', (job, error) => {
      console.error(`[worker] ${name} ${job?.id ?? '?'} failed: ${error.message}`);
    });
    worker.on('error', (error) => {
      console.error(`[worker] ${name} connection error: ${error.message}`);
    });

    workers.push(worker);
    console.log(`[worker] listening on ${name}`);
  }
  return workers;
}

export async function stopWorkers(): Promise<void> {
  await Promise.all(workers.map((worker) => worker.close()));
}
