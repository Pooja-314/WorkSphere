import type { DbPools } from '../../db/dbPools.js';

export interface DependencyCheckResult {
  appDb: boolean;
  authDb: boolean;
  platformAuditDb: boolean;
}

export class HealthRepository {
  constructor(private readonly dbPools: DbPools) {}

  public async checkDatabasePools(): Promise<DependencyCheckResult> {
    const [appDb, authDb, platformAuditDb] = await Promise.all([
      this.dbPools.appDb.ping().catch(() => false),
      this.dbPools.authDb.ping().catch(() => false),
      this.dbPools.platformAuditDb.ping().catch(() => false),
    ]);

    return { appDb, authDb, platformAuditDb };
  }
}
