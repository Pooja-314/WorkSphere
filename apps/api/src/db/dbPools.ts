import type { AppEnv } from '../config/env.js';
import { AppDbClient } from './appDb.js';
import { AuthDbClient } from '../modules/auth/authDbClient.js';
import { PlatformAuditDbClient } from '../modules/platform-audit/platformAuditDbClient.js';

export interface DbPools {
  appDb: AppDbClient;
  authDb: AuthDbClient;
  platformAuditDb: PlatformAuditDbClient;
  closeAll(): Promise<void>;
}

export function createDbPools(env: AppEnv): DbPools {
  const appDb = new AppDbClient(env.DATABASE_URL);
  const authDb = new AuthDbClient(env.DATABASE_AUTH_URL);
  const platformAuditDb = new PlatformAuditDbClient(env.DATABASE_PLATFORM_AUDIT_URL);

  return {
    appDb,
    authDb,
    platformAuditDb,
    async closeAll(): Promise<void> {
      await Promise.allSettled([appDb.close(), authDb.close(), platformAuditDb.close()]);
    },
  };
}
