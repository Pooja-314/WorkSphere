import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../../lib/errors.js';
import type { InvitationRequestMeta, InvitationService } from './invitation.service.js';
import type { CreateInvitationBody, InvitationTokenBody } from './invitation.schemas.js';

export class InvitationController {
  constructor(private readonly invitationService: InvitationService) {}

  private buildMeta(req: Request): InvitationRequestMeta {
    return {
      requestId: req.requestId || 'unknown',
      ipAddress: req.ip ?? null,
    };
  }

  public readonly create = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const invitation = await this.invitationService.createInvitation(
        req.tenant,
        req.body as CreateInvitationBody,
        this.buildMeta(req),
      );
      res.status(201).json({
        invitation,
        emailSent: this.invitationService.sendsEmail,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly list = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const invitations = await this.invitationService.listInvitations(req.tenant);
      res.status(200).json({
        invitations,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly revoke = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      await this.invitationService.revokeInvitation(
        req.tenant,
        req.params.invitationId as string,
        this.buildMeta(req),
      );
      res.status(200).json({
        message: 'Invitation revoked successfully',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly validate = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.user) {
        throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
      }
      const { token } = req.body as InvitationTokenBody;
      const invitation = await this.invitationService.validateInvitation(req.user.id, token);
      res.status(200).json({
        invitation,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly accept = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.user) {
        throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
      }
      const { token } = req.body as InvitationTokenBody;
      const membership = await this.invitationService.acceptInvitation(
        req.user.id,
        token,
        this.buildMeta(req),
      );
      res.status(200).json({
        membership,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };
}
