import 'dotenv/config';
import type { Server } from 'node:http';
import { getEnv } from './config/env.js';
import { createLogger } from './lib/logger.js';
import { createDbPools } from './db/dbPools.js';
import { createApp } from './app.js';

export function startServer(): void {
  const env = getEnv();
  const logger = createLogger(env.LOG_LEVEL, env.NODE_ENV);
  const dbPools = createDbPools(env);
  const app = createApp({ env, dbPools, logger });

  const host = process.env.HOST?.trim() || '127.0.0.1';
  const server: Server = app.listen(env.PORT, host, () => {
    logger.info({ host, port: env.PORT, env: env.NODE_ENV }, 'WorkSphere API listening');
  });

  let isShuttingDown = false;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated');

    const forceTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out; forcing exit');
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    server.close((closeErr) => {
      if (closeErr) {
        logger.error({ err: closeErr }, 'Error closing HTTP server');
      }
      void dbPools
        .closeAll()
        .then(() => {
          logger.info('PostgreSQL pools closed cleanly');
          process.exit(closeErr ? 1 : 0);
        })
        .catch((poolErr: unknown) => {
          logger.error({ err: poolErr }, 'Error closing PostgreSQL pools');
          process.exit(1);
        });
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

startServer();
