import { Job, Worker } from 'bullmq';
import { config } from '../../config';
import { createBullConnection } from '../../infra/redis';
import { logger } from '../../infra/logger';
import { DISPATCH_QUEUE, DispatchJobData, ExpiryJobData, dispatchQueue } from './queue';
import { processDispatch, processExpiry, processSweep } from './dispatch.service';

export async function handleDispatchJob(job: Pick<Job, 'name' | 'data'>): Promise<unknown> {
  switch (job.name) {
    case 'dispatch-order': {
      const data = job.data as DispatchJobData;
      // Legacy pre-fencing jobs omit `seq`: treat them as seq 0 so they cannot hijack seq >= 1 chains.
      return processDispatch({ ...data, seq: data.seq ?? 0 });
    }
    case 'offer-expiry':
      return processExpiry(job.data as ExpiryJobData);
    case 'dispatch-sweep':
      return processSweep();
    default:
      logger.warn({ name: job.name }, 'unknown job');
      return 'unknown';
  }
}

export async function startDispatchWorker(): Promise<Worker> {
  const worker = new Worker(DISPATCH_QUEUE, handleDispatchJob, {
    connection: createBullConnection(),
    concurrency: config.dispatch.concurrency,
  });
  worker.on('failed', (job, err) => logger.error({ job: job?.name, id: job?.id, err: err.message }, 'dispatch job failed'));
  worker.on('error', (err) => logger.error({ err: err.message }, 'dispatch worker error'));

  // Repeatable housekeeping job (idempotent upsert, safe with several instances).
  await dispatchQueue.upsertJobScheduler('dispatch-sweep-scheduler', { every: 15000 }, { name: 'dispatch-sweep', data: {} });
  await worker.waitUntilReady();
  logger.info({ concurrency: config.dispatch.concurrency }, 'dispatch worker started');
  return worker;
}
