import type { NextFunction, Request, Response } from 'express';
import type { Logger } from 'pino';
import type { ApiErrorPayload } from '@worksphere/shared-types';
import { AppError, NotFoundError } from '../lib/errors.js';

export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  next(new NotFoundError(`Route not found: ${req.method} ${req.path}`, 'ROUTE_NOT_FOUND'));
}

export function createErrorHandler(logger: Logger) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const requestId = req.requestId || 'unknown';

    // Handle oversized request payload from express.json() / express.raw()
    if (
      typeof err === 'object' &&
      err !== null &&
      'type' in err &&
      (err as { type?: unknown }).type === 'entity.too.large'
    ) {
      const payload: ApiErrorPayload = {
        error: {
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Request payload exceeds maximum allowed size',
          requestId,
        },
      };
      res.status(413).json(payload);
      return;
    }

    // Handle malformed JSON body from express.json()
    if (
      err instanceof SyntaxError &&
      'status' in err &&
      (err as { status?: number }).status === 400
    ) {
      const payload: ApiErrorPayload = {
        error: {
          code: 'INVALID_JSON',
          message: 'Malformed JSON request body',
          requestId,
        },
      };
      res.status(400).json(payload);
      return;
    }

    if (err instanceof AppError) {
      if (err.statusCode >= 500) {
        logger.error({ requestId, code: err.code, statusCode: err.statusCode }, err.message);
      } else {
        logger.warn({ requestId, code: err.code, statusCode: err.statusCode }, err.message);
      }

      const payload: ApiErrorPayload = {
        error: {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
          requestId,
        },
      };
      res.status(err.statusCode).json(payload);
      return;
    }

    // Never expose internal error messages, stack traces, SQL, or credentials
    logger.error({ requestId, err }, 'Unhandled application error');
    const payload: ApiErrorPayload = {
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred',
        requestId,
      },
    };
    res.status(500).json(payload);
  };
}
