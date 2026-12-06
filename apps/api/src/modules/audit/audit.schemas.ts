import { z } from 'zod';

export const auditLogsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
  action: z.string().trim().min(1).max(100).optional(),
  resourceType: z.string().trim().min(1).max(100).optional(),
  actorId: z.string().uuid().optional(),
});

export type AuditLogsQuery = z.infer<typeof auditLogsQuerySchema>;

export interface AuditLogDto {
  id: string;
  organizationId?: string;
  actorId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadata: Record<string, unknown> | null;
  correlationId: string;
  ipAddress: string | null;
  createdAt: string;
}
