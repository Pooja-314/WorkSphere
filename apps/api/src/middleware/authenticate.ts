import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { UnauthorizedError } from '../lib/errors.js';

const accessTokenPayloadSchema = z.object({
  sub: z.string().uuid(),
  isPlatformAdmin: z.boolean(),
  jti: z.string().min(1),
});

export type AccessTokenClaims = z.infer<typeof accessTokenPayloadSchema>;

/**
 * Foundation JWT authentication middleware.
 * Verifies the `Authorization: Bearer <token>` HS256 signature and attaches
 * `req.user = { id, isPlatformAdmin, jti }`.
 * Does NOT trust client-supplied organization or org-role headers/claims.
 */
export function createAuthenticateMiddleware(jwtAccessSecret: string) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const authHeader = req.header('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      next(
        new UnauthorizedError('Missing or invalid Authorization header', 'MISSING_ACCESS_TOKEN'),
      );
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      next(new UnauthorizedError('Missing access token', 'MISSING_ACCESS_TOKEN'));
      return;
    }

    try {
      const decoded = jwt.verify(token, jwtAccessSecret, {
        algorithms: ['HS256'],
      });
      const parsed = accessTokenPayloadSchema.safeParse(decoded);
      if (!parsed.success) {
        next(new UnauthorizedError('Invalid access token claims', 'INVALID_ACCESS_TOKEN'));
        return;
      }

      req.user = {
        id: parsed.data.sub,
        isPlatformAdmin: parsed.data.isPlatformAdmin,
        jti: parsed.data.jti,
      };
      next();
    } catch (err) {
      if (err instanceof jwt.TokenExpiredError) {
        next(new UnauthorizedError('Access token has expired', 'ACCESS_TOKEN_EXPIRED'));
        return;
      }
      next(new UnauthorizedError('Invalid access token', 'INVALID_ACCESS_TOKEN'));
    }
  };
}
