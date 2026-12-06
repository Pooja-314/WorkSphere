import type { NextFunction, Request, Response } from 'express';
import type { HealthService } from './health.service.js';

export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  public readonly getHealth = (req: Request, res: Response): void => {
    const health = this.healthService.getHealth();
    res.status(200).json({
      ...health,
      requestId: req.requestId,
    });
  };

  public readonly getReadiness = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const readiness = await this.healthService.getReadiness();
      const statusCode = readiness.ready ? 200 : 503;
      res.status(statusCode).json({
        status: readiness.status,
        service: readiness.service,
        timestamp: readiness.timestamp,
        checks: readiness.checks,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };
}
