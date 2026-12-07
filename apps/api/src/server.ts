import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import type { Logger } from 'pino';
import { getEnv } from './config/env.js';
import { createLogger } from './lib/logger.js';
import { createDbPools, type DbPools } from './db/dbPools.js';
import { createApp } from './app.js';
import { tenantEventBus, type TenantEventBus } from './modules/realtime/realtime.bus.js';
import {
  realtimeStreamRegistry,
  type RealtimeStreamRegistry,
} from './modules/realtime/realtime.routes.js';

export interface GracefulShutdownDeps {
  server: Pick<Server, 'close'> & { closeIdleConnections?: () => void };
  dbPools: Pick<DbPools, 'closeAll'>;
  eventBus: Pick<TenantEventBus, 'close'>;
  streamRegistry?: Pick<RealtimeStreamRegistry, 'closeAll'>;
  logger: Pick<Logger, 'info' | 'error'>;
  exit?: (code: number) => void;
  timeoutMs?: number;
}

export function createGracefulShutdown(
  deps: GracefulShutdownDeps,
): (signal: NodeJS.Signals) => Promise<void> {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const timeoutMs = deps.timeoutMs ?? 10_000;
  let shutdownPromise: Promise<void> | null = null;

  return (signal: NodeJS.Signals): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    deps.logger.info({ signal }, 'Graceful shutdown initiated');

    shutdownPromise = new Promise<void>((resolve) => {
      let exited = false;
      let hadError = false;
      const finish = (code: number): void => {
        if (exited) {
          return;
        }
        exited = true;
        clearTimeout(forceTimer);
        exit(code);
        resolve();
      };

      const forceTimer = setTimeout(() => {
        deps.logger.error('Graceful shutdown timed out; forcing exit');
        finish(1);
      }, timeoutMs);
      forceTimer.unref();

      deps.server.close((closeErr) => {
        if (closeErr) {
          hadError = true;
          deps.logger.error({ err: closeErr }, 'Error closing HTTP server');
        }

        void (async () => {
          try {
            await deps.eventBus.close();
            deps.logger.info('Realtime event bus closed cleanly');
          } catch (busErr: unknown) {
            hadError = true;
            deps.logger.error({ err: busErr }, 'Error closing realtime event bus');
          }

          try {
            await deps.dbPools.closeAll();
            deps.logger.info('PostgreSQL pools closed cleanly');
          } catch (poolErr: unknown) {
            hadError = true;
            deps.logger.error({ err: poolErr }, 'Error closing PostgreSQL pools');
          }

          finish(hadError ? 1 : 0);
        })();
      });

      if (deps.streamRegistry) {
        try {
          const closedStreams = deps.streamRegistry.closeAll('SERVER_SHUTDOWN');
          deps.logger.info({ closedStreams }, 'Active SSE streams closed cleanly');
        } catch (streamErr: unknown) {
          hadError = true;
          deps.logger.error({ err: streamErr }, 'Error closing active SSE streams');
        }
      }

      deps.server.closeIdleConnections?.();
    });

    return shutdownPromise;
  };
}

export function startServer(): void {
  const env = getEnv();
  const logger = createLogger(env.LOG_LEVEL, env.NODE_ENV);
  const dbPools = createDbPools(env);
  const app = createApp({ env, dbPools, logger });

  const host = process.env.HOST?.trim() || '127.0.0.1';
  const server: Server = app.listen(env.PORT, host, () => {
    logger.info({ host, port: env.PORT, env: env.NODE_ENV }, 'WorkSphere API listening');
  });

  const shutdown = createGracefulShutdown({
    server,
    dbPools,
    eventBus: tenantEventBus,
    streamRegistry: realtimeStreamRegistry,
    logger,
  });

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  startServer();
}
