import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { ForbiddenError } from '../../lib/errors.js';
import { getMetricsSnapshot } from '../../middleware/metrics.js';
import { HealthRepository } from './health.repository.js';
import { HealthService } from './health.service.js';
import { HealthController } from './health.controller.js';

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function hasValidServiceToken(req: Request, env?: AppEnv): boolean {
  const expected = env?.ANALYTICS_SERVICE_TOKEN;
  const presented = req.header('x-service-token')?.trim();
  if (!expected || !presented) {
    return false;
  }

  const presentedBuf = Buffer.from(presented, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (presentedBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(presentedBuf, expectedBuf);
}

export function createHealthRouter(dbPools: DbPools, env?: AppEnv): Router {
  const router = Router();
  const repo = new HealthRepository(dbPools);
  const service = new HealthService(repo);
  const controller = new HealthController(service);

  router.get('/health', controller.getHealth);
  router.get('/ready', controller.getReadiness);
  router.get('/metrics', (req: Request, res: Response, next: NextFunction) => {
    const clientIp = req.ip ?? '';
    if (!LOOPBACK_ADDRESSES.has(clientIp) && !hasValidServiceToken(req, env)) {
      next(new ForbiddenError('Metrics endpoint is restricted to internal callers', 'FORBIDDEN'));
      return;
    }

    res.status(200).json({
      ...getMetricsSnapshot(),
      requestId: req.requestId,
    });
  });

  return router;
}
