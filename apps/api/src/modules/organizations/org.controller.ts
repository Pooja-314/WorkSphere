import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../../lib/errors.js';
import type { OrgRequestMeta, OrganizationService } from './org.service.js';
import type {
  CreateOrganizationBody,
  SwitchOrganizationBody,
  UpdateMemberRoleBody,
  UpdateOrganizationBody,
} from './org.schemas.js';

export class OrganizationController {
  constructor(private readonly orgService: OrganizationService) {}

  private buildMeta(req: Request): OrgRequestMeta {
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
      if (!req.user) {
        throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
      }
      const organization = await this.orgService.createOrganization(
        req.user.id,
        req.body as CreateOrganizationBody,
        this.buildMeta(req),
      );
      res.status(201).json({
        organization,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly list = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.user) {
        throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
      }
      const organizations = await this.orgService.listUserOrganizations(req.user.id);
      res.status(200).json({
        organizations,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly switchActive = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.user) {
        throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
      }
      const { organizationId } = req.body as SwitchOrganizationBody;
      const organization = await this.orgService.switchOrganization(req.user.id, organizationId);
      res.status(200).json({
        organization,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly getById = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const organization = await this.orgService.getOrganization(req.tenant);
      res.status(200).json({
        organization,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly update = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const organization = await this.orgService.updateOrganization(
        req.tenant,
        req.body as UpdateOrganizationBody,
        this.buildMeta(req),
      );
      res.status(200).json({
        organization,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly listMembers = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const members = await this.orgService.listMembers(req.tenant);
      res.status(200).json({
        members,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly getMember = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const member = await this.orgService.getMember(req.tenant, req.params.userId as string);
      res.status(200).json({
        member,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly updateMemberRole = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const { role } = req.body as UpdateMemberRoleBody;
      const member = await this.orgService.updateMemberRole(
        req.tenant,
        req.params.userId as string,
        role,
        this.buildMeta(req),
      );
      res.status(200).json({
        member,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly removeMember = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      await this.orgService.removeMember(
        req.tenant,
        req.params.userId as string,
        this.buildMeta(req),
      );
      res.status(200).json({
        message: 'Member removed from organization',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };

  public readonly leave = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      await this.orgService.leaveOrganization(req.tenant, this.buildMeta(req));
      res.status(200).json({
        message: 'Left organization successfully',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };
}
