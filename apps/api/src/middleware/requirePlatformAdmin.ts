import type { NextFunction, Request, Response } from 'express';
import type { DbPools } from '../db/dbPools.js';
import { ForbiddenError, UnauthorizedError } from '../lib/errors.js';

interface PlatformAdminRow {
  is_platform_admin: boolean;
  is_active: boolean;
}

/**
 * Verifies live Platform Administrator status directly from `public.users`
 * under `app.current_user_id` — never trusting the JWT `isPlatformAdmin` claim alone.
 */
export function createRequirePlatformAdminMiddleware(dbPools: DbPools) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.user) {
        throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
      }

      const userId = req.user.id;
      const row = await dbPools.appDb.withUserTx(userId, async (client) => {
        const res = await client.query<PlatformAdminRow>(
          `SELECT is_platform_admin, is_active
           FROM public.users
           WHERE id = $1`,
          [userId],
        );
        return res.rows[0] ?? null;
      });

      if (!row || !row.is_active) {
        throw new ForbiddenError('Account is inactive', 'ACCOUNT_INACTIVE');
      }

      if (!row.is_platform_admin) {
        throw new ForbiddenError(
          'Platform administrator privileges required',
          'PLATFORM_ADMIN_REQUIRED',
        );
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}
