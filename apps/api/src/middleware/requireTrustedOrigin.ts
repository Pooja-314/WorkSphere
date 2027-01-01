import type { NextFunction, Request, Response } from 'express';
import { ForbiddenError } from '../lib/errors.js';

/**
 * Explicit CSRF / Origin protection middleware for cookie-authenticated state-changing endpoints
 * (e.g., `POST /api/v1/auth/refresh`, `POST /api/v1/auth/logout`).
 *
 * Independent of CORS middleware:
 * - Rejects `Sec-Fetch-Site: cross-site` even if other headers are spoofed/present.
 * - Requires exact origin match against `allowedOrigins` (never substring or suffix matching,
 *   so same-site sibling subdomains are rejected unless explicitly listed).
 * - Falls back to parsing `Referer` origin only when `Origin` is absent; rejects malformed
 *   or untrusted `Referer` values.
 * - Rejects requests that supply neither `Origin` nor `Referer`.
 */
export function createRequireTrustedOriginMiddleware(allowedOrigins: readonly string[]) {
  const exactAllowedOrigins = new Set(allowedOrigins.map((o) => new URL(o).origin));

  return (req: Request, _res: Response, next: NextFunction): void => {
    const fetchSite = req.header('sec-fetch-site')?.trim().toLowerCase();
    if (fetchSite === 'cross-site') {
      next(
        new ForbiddenError('Cross-site request blocked by CSRF protection', 'CSRF_ORIGIN_DENIED'),
      );
      return;
    }

    const originHeader = req.header('origin')?.trim();
    if (originHeader !== undefined && originHeader !== '') {
      let parsedOrigin: string;
      try {
        parsedOrigin = new URL(originHeader).origin;
      } catch {
        next(new ForbiddenError('Malformed Origin header', 'CSRF_ORIGIN_DENIED'));
        return;
      }

      if (!exactAllowedOrigins.has(parsedOrigin)) {
        next(new ForbiddenError('Untrusted Origin header', 'CSRF_ORIGIN_DENIED'));
        return;
      }

      next();
      return;
    }

    const refererHeader = req.header('referer')?.trim();
    if (refererHeader !== undefined && refererHeader !== '') {
      let parsedRefererOrigin: string;
      try {
        parsedRefererOrigin = new URL(refererHeader).origin;
      } catch {
        next(new ForbiddenError('Malformed Referer header', 'CSRF_ORIGIN_DENIED'));
        return;
      }

      if (!exactAllowedOrigins.has(parsedRefererOrigin)) {
        next(new ForbiddenError('Untrusted Referer origin', 'CSRF_ORIGIN_DENIED'));
        return;
      }

      next();
      return;
    }

    next(
      new ForbiddenError(
        'Missing Origin and Referer headers on cookie-authenticated endpoint',
        'CSRF_ORIGIN_DENIED',
      ),
    );
  };
}
