import type { OrganizationRole } from '@worksphere/shared-types';

export interface AuthenticatedUser {
  id: string;
  isPlatformAdmin: boolean;
  jti: string;
}

export interface TenantContext {
  organizationId: string;
  userId: string;
  role: OrganizationRole;
}

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      user?: AuthenticatedUser;
      tenant?: TenantContext;
    }
  }
}

export {};
