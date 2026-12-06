import type { DependencyCheckResult, HealthRepository } from './health.repository.js';

export interface HealthStatus {
  status: 'ok';
  service: 'worksphere-api';
  timestamp: string;
  uptimeSeconds: number;
}

export interface ReadinessStatus {
  ready: boolean;
  status: 'ready' | 'not_ready';
  service: 'worksphere-api';
  timestamp: string;
  checks: DependencyCheckResult;
}

export class HealthService {
  constructor(private readonly healthRepo: HealthRepository) {}

  public getHealth(): HealthStatus {
    return {
      status: 'ok',
      service: 'worksphere-api',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
    };
  }

  public async getReadiness(): Promise<ReadinessStatus> {
    const checks = await this.healthRepo.checkDatabasePools();
    const ready = checks.appDb && checks.authDb && checks.platformAuditDb;
    return {
      ready,
      status: ready ? 'ready' : 'not_ready',
      service: 'worksphere-api',
      timestamp: new Date().toISOString(),
      checks,
    };
  }
}
