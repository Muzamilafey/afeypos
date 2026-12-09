import http from 'node:http';
import { loadEnv } from './config/env.js';
import { logger } from './lib/logger.js';
import { connectDatabase, disconnectDatabase } from './db/connection.js';
import { createApp } from './app.js';
import { attachRealtime, closeRealtime } from './realtime/socket.js';
import { startWorker, stopWorker } from './jobs/queue.js';
import { startScheduler, stopScheduler } from './jobs/scheduler.js';
import { bootstrap } from './bootstrap.js';
import { startBranchSync, stopBranchSync } from './modules/sync/branch.js';
import { setUpdateShutdownHandler } from './modules/softwareUpdates/runtime.js';

async function main() {
  const e = loadEnv();
  await connectDatabase(e.MONGODB_URI, { requireReplicaSet: e.MONGODB_REQUIRE_REPLICA_SET });
  await bootstrap();
  const app = createApp();
  const server = http.createServer(app);
  let shuttingDown: Promise<void> | null = null;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return shuttingDown;
    shuttingDown = (async () => {
      logger.info({ signal }, 'shutting down');
      stopScheduler();
      stopWorker();
      stopBranchSync();
      closeRealtime();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await disconnectDatabase();
      process.exit(0);
    })();
    return shuttingDown;
  };
  setUpdateShutdownHandler(() => shutdown('software update'));
  attachRealtime(server, e.CORS_ORIGINS.split(',').map((s) => s.trim()));
  if (e.JOBS_ENABLED) {
    startWorker(500);
    startScheduler();
  }
  startBranchSync();
  server.listen(e.PORT, e.HOST, () => logger.info({ port: e.PORT, host: e.HOST, mode: e.DEPLOYMENT_MODE }, 'Afey POS server listening'));

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err: err?.message ?? err }, 'failed to start');
  console.error(err?.message ?? err);
  process.exit(1);
});
