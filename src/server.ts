import http from 'http';
import type { Worker } from 'bullmq';
import { createApp } from './app';
import { config } from './config';
import { logger } from './infra/logger';
import { connectMongo, disconnectMongo } from './infra/mongo';
import { disconnectRedis } from './infra/redis';
import { ensureIndexes } from './models';
import { startDispatchWorker } from './modules/dispatch/dispatch.worker';
import { dispatchQueue } from './modules/dispatch/queue';
import { trackingHub } from './modules/tracking/hub';

async function main() {
  await connectMongo();
  await ensureIndexes();
  await trackingHub.start();

  const app = createApp();
  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  let worker: Worker | undefined;
  if (config.dispatch.runWorkers) worker = await startDispatchWorker();

  await new Promise<void>((resolve) => server.listen(config.port, resolve));
  logger.info({ port: config.port, env: config.env, workers: config.dispatch.runWorkers, eval: config.enableEvalEndpoints }, 'tomato-live listening');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'graceful shutdown started');
    const force = setTimeout(() => {
      logger.error('forced exit after timeout');
      process.exit(1);
    }, 20_000);
    force.unref();
    try {
      // 1. stop accepting new connections; end SSE streams so server.close() can finish
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      trackingHub.closeAll();
      server.closeIdleConnections();
      // 2. let in-flight dispatch jobs finish, then stop workers and the queue
      if (worker) await worker.close();
      await dispatchQueue.close();
      await closed;
      await trackingHub.stop();
      // 3. close datastores
      await disconnectMongo();
      await disconnectRedis();
      logger.info('graceful shutdown complete');
      clearTimeout(force);
      process.exit(0);
    } catch (err) {
      logger.error({ err: (err as Error).message }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandledRejection'));
}

main().catch((err) => {
  logger.error({ err: (err as Error).message }, 'fatal startup error');
  process.exit(1);
});
