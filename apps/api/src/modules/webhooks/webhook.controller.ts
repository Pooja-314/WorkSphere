import type { Request, Response, NextFunction } from 'express';
import type { WebhookService } from './webhook.service.js';
import type {
  CreateWebhookInput,
  ListDeliveriesQuery,
  ListWebhooksQuery,
  UpdateWebhookInput,
} from './webhook.schemas.js';

function extractAuditMeta(req: Request) {
  return {
    actorUserId: req.tenant!.userId,
    correlationId: req.requestId || 'unknown',
    ipAddress: req.ip ?? null,
    userAgent: req.get('user-agent') ?? null,
  };
}

export class WebhookController {
  constructor(private readonly service: WebhookService) {}

  createEndpoint = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const result = await this.service.createEndpoint(
        req.tenant!.organizationId,
        req.body as CreateWebhookInput,
        extractAuditMeta(req),
      );
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  };

  listEndpoints = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const result = await this.service.listEndpoints(
        req.tenant!.organizationId,
        req.tenant!.userId,
        req.query as unknown as ListWebhooksQuery,
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };

  getEndpoint = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const endpoint = await this.service.getEndpoint(
        req.tenant!.organizationId,
        String(req.params.webhookId),
        req.tenant!.userId,
      );
      res.status(200).json({ endpoint });
    } catch (err) {
      next(err);
    }
  };

  updateEndpoint = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const endpoint = await this.service.updateEndpoint(
        req.tenant!.organizationId,
        String(req.params.webhookId),
        req.body as UpdateWebhookInput,
        extractAuditMeta(req),
      );
      res.status(200).json({ endpoint });
    } catch (err) {
      next(err);
    }
  };

  deleteEndpoint = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const endpoint = await this.service.deleteEndpoint(
        req.tenant!.organizationId,
        String(req.params.webhookId),
        extractAuditMeta(req),
      );
      res.status(200).json({ endpoint });
    } catch (err) {
      next(err);
    }
  };

  rotateSecret = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const result = await this.service.rotateSecret(
        req.tenant!.organizationId,
        String(req.params.webhookId),
        extractAuditMeta(req),
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };

  reencryptSecret = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const result = await this.service.reencryptSecret(
        req.tenant!.organizationId,
        String(req.params.webhookId),
        extractAuditMeta(req),
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };

  listDeliveries = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const result = await this.service.listDeliveries(
        req.tenant!.organizationId,
        String(req.params.webhookId),
        req.tenant!.userId,
        req.query as unknown as ListDeliveriesQuery,
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };

  getDelivery = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const delivery = await this.service.getDelivery(
        req.tenant!.organizationId,
        String(req.params.deliveryId),
        req.tenant!.userId,
      );
      res.status(200).json({ delivery });
    } catch (err) {
      next(err);
    }
  };

  replayDelivery = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const delivery = await this.service.replayDelivery(
        req.tenant!.organizationId,
        String(req.params.deliveryId),
        extractAuditMeta(req),
      );
      res.status(202).json({ delivery });
    } catch (err) {
      next(err);
    }
  };
}
