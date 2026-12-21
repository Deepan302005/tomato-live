/** Standalone dispatch worker process (optional): `RUN_WORKERS=false` on the API, `npm run worker` elsewhere. */
import { logger } from './infra/logger';
import { connectMongo, disconnectMongo } from './infra/mongo';
import { disconnectRedis } from './infra/redis';
import { ensureIndexes } from './models';
import { startDispatchWorker } from './modules/dispatch/dispatch.worker';
import { dispatchQueue } from './modules/dispatch/queue';

async function main() {
  await connectMongo();
  await ensureIndexes();
  const worker = await startDispatchWorker();
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'worker shutting down');
    const force = setTimeout(() => {
      logger.error('worker forced exit after timeout');
      process.exit(1);
    }, 20_000);
    force.unref();
    try {
      await worker.close();
      await dispatchQueue.close();
      await disconnectMongo();
      await disconnectRedis();
      clearTimeout(force);
      process.exit(0);
    } catch (err) {
      logger.error({ err: (err as Error).message }, 'error during worker shutdown');
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandledRejection'));
}
main().catch((err) => {
  logger.error({ err: (err as Error).message }, 'fatal worker error');
  process.exit(1);
});
