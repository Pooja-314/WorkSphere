import { Router } from 'express';
import type { DbPools } from '../../db/dbPools.js';
import { HealthRepository } from './health.repository.js';
import { HealthService } from './health.service.js';
import { HealthController } from './health.controller.js';

export function createHealthRouter(dbPools: DbPools): Router {
  const router = Router();
  const repo = new HealthRepository(dbPools);
  const service = new HealthService(repo);
  const controller = new HealthController(service);

  router.get('/health', controller.getHealth);
  router.get('/ready', controller.getReadiness);

  return router;
}
