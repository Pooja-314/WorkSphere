import type { DbPools } from '../../db/dbPools.js';
import type { TenantContext } from '../../types/express.js';
import { NotFoundError, ValidationError } from '../../lib/errors.js';
import { assertOrgPermission } from '../../lib/rbac.js';
import {
  validateActionConfigForType,
  type CreateWorkflowBody,
  type ListWorkflowExecutionsQuery,
  type ListWorkflowsQuery,
  type UpdateWorkflowBody,
  type WorkflowActionType,
  type WorkflowExecutionDto,
  type WorkflowRuleDto,
} from './workflow.schemas.js';
import {
  toWorkflowExecutionDto,
  toWorkflowRuleDto,
  WorkflowRepository,
} from './workflow.repository.js';

export interface WorkflowRequestMeta {
  requestId: string;
  ipAddress: string | null;
}

export class WorkflowService {
  private readonly repo: WorkflowRepository;

  constructor(
    private readonly dbPools: DbPools,
    repo?: WorkflowRepository,
  ) {
    this.repo = repo ?? new WorkflowRepository();
  }

  private async validateReferencedUsers(
    client: Parameters<WorkflowRepository['userHasActiveOrgMembership']>[0],
    organizationId: string,
    actionType: WorkflowActionType,
    actionConfig: Record<string, unknown>,
  ): Promise<void> {
    const userIdToCheck =
      actionType === 'ASSIGN_USER'
        ? (actionConfig.assigneeId as string | undefined)
        : actionType === 'SEND_NOTIFICATION'
          ? (actionConfig.recipientUserId as string | undefined)
          : undefined;

    if (userIdToCheck) {
      const valid = await this.repo.userHasActiveOrgMembership(
        client,
        organizationId,
        userIdToCheck,
      );
      if (!valid) {
        throw new ValidationError('Referenced user must be an active member of this organization', [
          { field: 'actionConfig', code: 'INVALID_ORG_MEMBER' },
        ]);
      }
    }
  }

  public async createWorkflow(
    tenant: TenantContext,
    input: CreateWorkflowBody,
    meta: WorkflowRequestMeta,
  ): Promise<WorkflowRuleDto> {
    assertOrgPermission(tenant.role, 'workflow:write');

    const normalizedActionConfig = validateActionConfigForType(
      input.actionType,
      input.actionConfig,
    );
    if (!normalizedActionConfig) {
      throw new ValidationError('Invalid actionConfig for actionType');
    }

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        await this.validateReferencedUsers(
          client,
          tenant.organizationId,
          input.actionType,
          normalizedActionConfig,
        );

        const created = await this.repo.createRule(client, {
          organizationId: tenant.organizationId,
          name: input.name,
          triggerType: input.triggerType,
          conditions: input.conditions,
          actionType: input.actionType,
          actionConfig: normalizedActionConfig,
          isActive: input.isActive,
          authorizedById: tenant.userId,
        });

        await this.repo.writeAuditLog(client, {
          organizationId: tenant.organizationId,
          actorId: tenant.userId,
          action: 'WORKFLOW_RULE_CREATED',
          resourceId: created.id,
          metadata: {
            name: created.name,
            triggerType: created.trigger_type,
            actionType: created.action_type,
            isActive: created.is_active,
          },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });

        return toWorkflowRuleDto(created);
      },
    );
  }

  public async listWorkflows(
    tenant: TenantContext,
    query: ListWorkflowsQuery,
  ): Promise<{
    workflows: WorkflowRuleDto[];
    pagination: { total: number; limit: number; offset: number };
  }> {
    assertOrgPermission(tenant.role, 'workflow:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const { rows, total } = await this.repo.listRules(client, tenant.organizationId, query);
        return {
          workflows: rows.map(toWorkflowRuleDto),
          pagination: { total, limit: query.limit, offset: query.offset },
        };
      },
    );
  }

  public async getWorkflow(tenant: TenantContext, workflowId: string): Promise<WorkflowRuleDto> {
    assertOrgPermission(tenant.role, 'workflow:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const row = await this.repo.findRuleById(client, tenant.organizationId, workflowId);
        if (!row) {
          throw new NotFoundError('Workflow rule not found', 'WORKFLOW_NOT_FOUND');
        }
        return toWorkflowRuleDto(row);
      },
    );
  }

  public async updateWorkflow(
    tenant: TenantContext,
    workflowId: string,
    input: UpdateWorkflowBody,
    meta: WorkflowRequestMeta,
  ): Promise<WorkflowRuleDto> {
    assertOrgPermission(tenant.role, 'workflow:write');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const existing = await this.repo.findRuleById(client, tenant.organizationId, workflowId);
        if (!existing) {
          throw new NotFoundError('Workflow rule not found', 'WORKFLOW_NOT_FOUND');
        }

        let validatedActionConfig: Record<string, unknown> | undefined;
        if (input.actionConfig !== undefined) {
          const parsed = validateActionConfigForType(existing.action_type, input.actionConfig);
          if (!parsed) {
            throw new ValidationError(
              `actionConfig does not match schema for actionType ${existing.action_type}`,
            );
          }
          await this.validateReferencedUsers(
            client,
            tenant.organizationId,
            existing.action_type,
            parsed,
          );
          validatedActionConfig = parsed;
        }

        const updated = await this.repo.updateRule(
          client,
          tenant.organizationId,
          workflowId,
          tenant.userId,
          {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.conditions !== undefined ? { conditions: input.conditions } : {}),
            ...(validatedActionConfig !== undefined ? { actionConfig: validatedActionConfig } : {}),
            ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          },
        );
        if (!updated) {
          throw new NotFoundError('Workflow rule not found', 'WORKFLOW_NOT_FOUND');
        }

        await this.repo.writeAuditLog(client, {
          organizationId: tenant.organizationId,
          actorId: tenant.userId,
          action: 'WORKFLOW_RULE_UPDATED',
          resourceId: updated.id,
          metadata: {
            name: updated.name,
            isActive: updated.is_active,
          },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });

        return toWorkflowRuleDto(updated);
      },
    );
  }

  public async deleteWorkflow(
    tenant: TenantContext,
    workflowId: string,
    meta: WorkflowRequestMeta,
  ): Promise<void> {
    assertOrgPermission(tenant.role, 'workflow:write');

    await this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const existing = await this.repo.findRuleById(client, tenant.organizationId, workflowId);
        if (!existing) {
          throw new NotFoundError('Workflow rule not found', 'WORKFLOW_NOT_FOUND');
        }

        const deleted = await this.repo.deleteRule(client, tenant.organizationId, workflowId);
        if (!deleted) {
          throw new NotFoundError('Workflow rule not found', 'WORKFLOW_NOT_FOUND');
        }

        await this.repo.writeAuditLog(client, {
          organizationId: tenant.organizationId,
          actorId: tenant.userId,
          action: 'WORKFLOW_RULE_DELETED',
          resourceId: existing.id,
          metadata: {
            name: existing.name,
            triggerType: existing.trigger_type,
            actionType: existing.action_type,
          },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });
      },
    );
  }

  public async listExecutions(
    tenant: TenantContext,
    workflowId: string,
    query: ListWorkflowExecutionsQuery,
  ): Promise<{
    executions: WorkflowExecutionDto[];
    pagination: { total: number; limit: number; offset: number };
  }> {
    assertOrgPermission(tenant.role, 'workflow:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const existing = await this.repo.findRuleById(client, tenant.organizationId, workflowId);
        if (!existing) {
          throw new NotFoundError('Workflow rule not found', 'WORKFLOW_NOT_FOUND');
        }

        const { rows, total } = await this.repo.listExecutions(
          client,
          tenant.organizationId,
          workflowId,
          query,
        );
        return {
          executions: rows.map(toWorkflowExecutionDto),
          pagination: { total, limit: query.limit, offset: query.offset },
        };
      },
    );
  }
}
