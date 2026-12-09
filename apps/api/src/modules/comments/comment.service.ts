import type { DbPools } from '../../db/dbPools.js';
import type { TenantContext } from '../../types/express.js';
import { ForbiddenError, NotFoundError } from '../../lib/errors.js';
import { assertOrgPermission } from '../../lib/rbac.js';
import { CommentRepository, toCommentDto } from './comment.repository.js';
import type {
  CommentDto,
  CreateCommentBody,
  ListCommentsQuery,
  UpdateCommentBody,
} from './comment.schemas.js';

export interface CommentRequestMeta {
  requestId: string;
  ipAddress: string | null;
}

export class CommentService {
  private readonly repo: CommentRepository;

  constructor(
    private readonly dbPools: DbPools,
    repo?: CommentRepository,
  ) {
    this.repo = repo ?? new CommentRepository();
  }

  public async createComment(
    tenant: TenantContext,
    taskId: string,
    input: CreateCommentBody,
    meta: CommentRequestMeta,
  ): Promise<CommentDto> {
    assertOrgPermission(tenant.role, 'task:write');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const taskRef = await this.repo.findTaskRef(client, tenant.organizationId, taskId);
        if (!taskRef) {
          throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');
        }

        const created = await this.repo.createComment(client, {
          organizationId: tenant.organizationId,
          taskId,
          authorId: tenant.userId,
          body: input.body,
        });

        await this.repo.insertTaskActivity(client, {
          organizationId: tenant.organizationId,
          taskId,
          actorId: tenant.userId,
          action: 'COMMENT_ADDED',
          oldValues: null,
          newValues: { commentId: created.id, authorId: created.author_id },
          taskVersion: taskRef.version,
          requestId: meta.requestId,
        });

        await this.repo.insertOutboxEvent(client, {
          organizationId: tenant.organizationId,
          eventType: 'comment.created',
          aggregateType: 'comment',
          aggregateId: created.id,
          payload: {
            commentId: created.id,
            taskId: created.task_id,
            projectId: taskRef.project_id,
            organizationId: created.organization_id,
            authorId: created.author_id,
          },
          correlationId: meta.requestId,
          idempotencyKey: `comment.created:${created.id}`,
        });

        return toCommentDto(created);
      },
    );
  }

  public async listTaskComments(
    tenant: TenantContext,
    taskId: string,
    query: ListCommentsQuery,
  ): Promise<{
    comments: CommentDto[];
    pagination: { total: number; limit: number; offset: number };
  }> {
    assertOrgPermission(tenant.role, 'task:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const taskRef = await this.repo.findTaskRef(client, tenant.organizationId, taskId);
        if (!taskRef) {
          throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');
        }

        const { rows, total } = await this.repo.listTaskComments(
          client,
          tenant.organizationId,
          taskId,
          query,
        );

        return {
          comments: rows.map(toCommentDto),
          pagination: { total, limit: query.limit, offset: query.offset },
        };
      },
    );
  }

  public async updateComment(
    tenant: TenantContext,
    commentId: string,
    input: UpdateCommentBody,
    meta: CommentRequestMeta,
  ): Promise<CommentDto> {
    assertOrgPermission(tenant.role, 'task:write');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const existing = await this.repo.findCommentById(client, tenant.organizationId, commentId);
        if (!existing) {
          throw new NotFoundError('Comment not found', 'COMMENT_NOT_FOUND');
        }

        if (existing.author_id !== tenant.userId) {
          throw new ForbiddenError(
            'Only the comment author can edit this comment',
            'COMMENT_AUTHOR_REQUIRED',
          );
        }

        const taskRef = await this.repo.findTaskRef(
          client,
          tenant.organizationId,
          existing.task_id,
        );
        if (!taskRef) {
          throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');
        }

        const updated = await this.repo.updateCommentBody(
          client,
          tenant.organizationId,
          commentId,
          input.body,
        );
        if (!updated) {
          throw new NotFoundError('Comment not found', 'COMMENT_NOT_FOUND');
        }

        await this.repo.insertTaskActivity(client, {
          organizationId: tenant.organizationId,
          taskId: updated.task_id,
          actorId: tenant.userId,
          action: 'COMMENT_UPDATED',
          oldValues: { commentId: updated.id },
          newValues: { commentId: updated.id },
          taskVersion: taskRef.version,
          requestId: meta.requestId,
        });

        await this.repo.insertOutboxEvent(client, {
          organizationId: tenant.organizationId,
          eventType: 'comment.updated',
          aggregateType: 'comment',
          aggregateId: updated.id,
          payload: {
            commentId: updated.id,
            taskId: updated.task_id,
            projectId: taskRef.project_id,
            organizationId: updated.organization_id,
            actorId: tenant.userId,
          },
          correlationId: meta.requestId,
          idempotencyKey: `comment.updated:${updated.id}:${meta.requestId}`,
        });

        return toCommentDto(updated);
      },
    );
  }

  public async deleteComment(
    tenant: TenantContext,
    commentId: string,
    meta: CommentRequestMeta,
  ): Promise<void> {
    assertOrgPermission(tenant.role, 'task:write');

    await this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const existing = await this.repo.findCommentById(client, tenant.organizationId, commentId);
        if (!existing) {
          throw new NotFoundError('Comment not found', 'COMMENT_NOT_FOUND');
        }

        const canDelete =
          existing.author_id === tenant.userId ||
          tenant.role === 'OWNER' ||
          tenant.role === 'PROJECT_MANAGER';

        if (!canDelete) {
          throw new ForbiddenError(
            'You do not have permission to delete this comment',
            'COMMENT_DELETE_FORBIDDEN',
          );
        }

        const taskRef = await this.repo.findTaskRef(
          client,
          tenant.organizationId,
          existing.task_id,
        );
        if (!taskRef) {
          throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');
        }

        const deleted = await this.repo.deleteCommentById(client, tenant.organizationId, commentId);
        if (!deleted) {
          throw new NotFoundError('Comment not found', 'COMMENT_NOT_FOUND');
        }

        await this.repo.insertTaskActivity(client, {
          organizationId: tenant.organizationId,
          taskId: existing.task_id,
          actorId: tenant.userId,
          action: 'COMMENT_DELETED',
          oldValues: { commentId: existing.id, authorId: existing.author_id },
          newValues: null,
          taskVersion: taskRef.version,
          requestId: meta.requestId,
        });

        await this.repo.insertOutboxEvent(client, {
          organizationId: tenant.organizationId,
          eventType: 'comment.deleted',
          aggregateType: 'comment',
          aggregateId: existing.id,
          payload: {
            commentId: existing.id,
            taskId: existing.task_id,
            projectId: taskRef.project_id,
            organizationId: existing.organization_id,
            actorId: tenant.userId,
          },
          correlationId: meta.requestId,
          idempotencyKey: `comment.deleted:${existing.id}`,
        });
      },
    );
  }
}
