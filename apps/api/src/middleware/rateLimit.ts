import rateLimit, { type RateLimitRequestHandler } from 'express-rate-limit';
import type { Request, Response } from 'express';
import type { ApiErrorPayload } from '@worksphere/shared-types';

export interface RateLimiterOptions {
  windowMs: number;
  max: number;
  message?: string;
}

/**
 * Creates an Express rate limiter using the built-in in-memory store as a safe
 * zero-cost local fallback (Redis-backed store can be plugged in via `store` in production).
 */
export function createRateLimiter(options: RateLimiterOptions): RateLimitRequestHandler {
  return rateLimit({
    windowMs: options.windowMs,
    limit: options.max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req: Request, res: Response) => {
      const payload: ApiErrorPayload = {
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: options.message ?? 'Too many requests, please try again later',
          requestId: req.requestId || 'unknown',
        },
      };
      res.status(429).json(payload);
    },
  });
}
