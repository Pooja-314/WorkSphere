import crypto from 'node:crypto';
import type { Logger } from 'pino';
import type { DbPools } from '../../db/dbPools.js';
import type { ObjectStorage } from '../../lib/storage.js';
import type { TenantContext } from '../../types/express.js';
import { AppError, ForbiddenError, NotFoundError, ValidationError } from '../../lib/errors.js';
import { assertOrgPermission } from '../../lib/rbac.js';
import { AttachmentRepository, toAttachmentDto } from './attachment.repository.js';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  matchesMimeMagicBytes,
  normalizeMimeType,
  sanitizeFileName,
  type AttachmentDto,
  type ListAttachmentsQuery,
} from './attachment.schemas.js';

export interface AttachmentRequestMeta {
  requestId: string;
  ipAddress: string | null;
}

export interface UploadAttachmentInput {
  rawFileName: string;
  rawContentType: string | undefined;
  body: Buffer;
}

export class AttachmentService {
  private readonly repo: AttachmentRepository;

  constructor(
    private readonly dbPools: DbPools,
    private readonly storage: ObjectStorage,
    private readonly maxBytes: number,
    private readonly logger?: Logger,
    repo?: AttachmentRepository,
  ) {
    this.repo = repo ?? new AttachmentRepository();
  }

  /**
   * Cryptographically random, tenant-prefixed storage key.
   * Never incorporates user-supplied filenames or paths.
   */
  private generateStorageKey(organizationId: string, taskId: string): string {
    const idPart = crypto.randomUUID();
    const randPart = crypto.randomBytes(16).toString('hex');
    return `org/${organizationId}/tasks/${taskId}/${idPart}-${randPart}`;
  }

  /**
   * Explicit 3-stage upload lifecycle to bridge PostgreSQL and MinIO safely:
   *  1. Pre-flight authorization, MIME/magic-byte/size validation & task check.
   *  2. Pending object upload to MinIO (invisible to API until DB commits).
   *  3. Atomic PostgreSQL finalize (metadata + activity + outbox); if DB fails,
   *     compensating cleanup immediately deletes the pending object from MinIO.
   */
  public async uploadAttachment(
    tenant: TenantContext,
    taskId: string,
    input: UploadAttachmentInput,
    meta: AttachmentRequestMeta,
  ): Promise<AttachmentDto> {
    assertOrgPermission(tenant.role, 'task:write');

    const fileName = sanitizeFileName(input.rawFileName);
    if (!fileName) {
      throw new ValidationError('A valid X-File-Name header is required', [
        { field: 'X-File-Name', code: 'INVALID_FILE_NAME' },
      ]);
    }

    const mimeType = normalizeMimeType(input.rawContentType);
    if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(mimeType)) {
      throw new ValidationError('Unsupported attachment MIME type', [
        { field: 'Content-Type', code: 'UNSUPPORTED_MIME_TYPE' },
      ]);
    }

    if (!Buffer.isBuffer(input.body) || input.body.length === 0) {
      throw new ValidationError('Attachment body must not be empty', [
        { field: 'body', code: 'EMPTY_FILE' },
      ]);
    }

    if (input.body.length > this.maxBytes) {
      throw new AppError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Attachment exceeds maximum allowed size of ${this.maxBytes} bytes`,
      );
    }

    if (!matchesMimeMagicBytes(mimeType, input.body)) {
      throw new ValidationError('File content does not match declared Content-Type', [
        { field: 'Content-Type', code: 'MIME_SIGNATURE_MISMATCH' },
      ]);
    }

    // Stage 1: Verify task belongs to active organization before writing bytes to MinIO
    const preflightTask = await this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => this.repo.findTaskRef(client, tenant.organizationId, taskId),
    );
    if (!preflightTask) {
      throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');
    }

    // Stage 2: Upload pending object to MinIO (not yet referenced in PostgreSQL)
    const storageKey = this.generateStorageKey(tenant.organizationId, taskId);
    await this.storage.putObject({
      key: storageKey,
      body: input.body,
      contentType: mimeType,
    });

    // Stage 3: Atomically finalize metadata + activity + outbox in PostgreSQL
    try {
      return await this.dbPools.appDb.withTenantTx(
        { organizationId: tenant.organizationId, userId: tenant.userId },
        async (client) => {
          const taskRef = await this.repo.findTaskRef(client, tenant.organizationId, taskId);
          if (!taskRef) {
            throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');
          }

          const created = await this.repo.createAttachment(client, {
            organizationId: tenant.organizationId,
            taskId,
            uploadedById: tenant.userId,
            fileName,
            mimeType,
            sizeBytes: input.body.length,
            storageKey,
          });

          await this.repo.insertTaskActivity(client, {
            organizationId: tenant.organizationId,
            taskId,
            actorId: tenant.userId,
            action: 'ATTACHMENT_ADDED',
            oldValues: null,
            newValues: {
              attachmentId: created.id,
              fileName: created.file_name,
              mimeType: created.mime_type,
              sizeBytes: created.size_bytes,
            },
            taskVersion: taskRef.version,
            requestId: meta.requestId,
          });

          await this.repo.insertOutboxEvent(client, {
            organizationId: tenant.organizationId,
            eventType: 'attachment.uploaded',
            aggregateType: 'attachment',
            aggregateId: created.id,
            payload: {
              attachmentId: created.id,
              taskId: created.task_id,
              projectId: taskRef.project_id,
              organizationId: created.organization_id,
              uploadedById: created.uploaded_by_id,
              fileName: created.file_name,
              mimeType: created.mime_type,
              sizeBytes: created.size_bytes,
            },
            correlationId: meta.requestId,
            idempotencyKey: `attachment.uploaded:${created.id}`,
          });

          return toAttachmentDto(created);
        },
      );
    } catch (dbError) {
      // Compensating cleanup: remove pending MinIO object so failed DB commits leave no orphan
      try {
        await this.storage.deleteObject(storageKey);
      } catch {
        this.logger?.warn(
          { requestId: meta.requestId, organizationId: tenant.organizationId, taskId },
          'Compensating object storage cleanup failed; deferred to orphan reconciler',
        );
      }
      throw dbError;
    }
  }

  public async listTaskAttachments(
    tenant: TenantContext,
    taskId: string,
    query: ListAttachmentsQuery,
  ): Promise<{
    attachments: AttachmentDto[];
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

        const { rows, total } = await this.repo.listTaskAttachments(
          client,
          tenant.organizationId,
          taskId,
          query,
        );
        return {
          attachments: rows.map(toAttachmentDto),
          pagination: { total, limit: query.limit, offset: query.offset },
        };
      },
    );
  }

  public async listProjectAttachments(
    tenant: TenantContext,
    projectId: string,
    query: ListAttachmentsQuery,
  ): Promise<{
    attachments: AttachmentDto[];
    pagination: { total: number; limit: number; offset: number };
  }> {
    assertOrgPermission(tenant.role, 'task:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const projectExists = await this.repo.projectExistsInOrg(
          client,
          tenant.organizationId,
          projectId,
        );
        if (!projectExists) {
          throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
        }

        const { rows, total } = await this.repo.listProjectAttachments(
          client,
          tenant.organizationId,
          projectId,
          query,
        );
        return {
          attachments: rows.map(toAttachmentDto),
          pagination: { total, limit: query.limit, offset: query.offset },
        };
      },
    );
  }

  public async getAttachmentMetadata(
    tenant: TenantContext,
    attachmentId: string,
  ): Promise<AttachmentDto> {
    assertOrgPermission(tenant.role, 'task:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const row = await this.repo.findAttachmentById(client, tenant.organizationId, attachmentId);
        if (!row) {
          throw new NotFoundError('Attachment not found', 'ATTACHMENT_NOT_FOUND');
        }
        return toAttachmentDto(row);
      },
    );
  }

  public async downloadAttachment(
    tenant: TenantContext,
    attachmentId: string,
  ): Promise<{ attachment: AttachmentDto; body: Buffer }> {
    assertOrgPermission(tenant.role, 'task:read');

    // Verify tenant & resource access in PostgreSQL before touching MinIO
    const row = await this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => this.repo.findAttachmentById(client, tenant.organizationId, attachmentId),
    );
    if (!row) {
      throw new NotFoundError('Attachment not found', 'ATTACHMENT_NOT_FOUND');
    }

    const stored = await this.storage.getObject(row.storage_key);
    return {
      attachment: toAttachmentDto(row),
      body: stored.body,
    };
  }

  public async deleteAttachment(
    tenant: TenantContext,
    attachmentId: string,
    meta: AttachmentRequestMeta,
  ): Promise<void> {
    assertOrgPermission(tenant.role, 'task:write');

    // Stage 1: Atomically remove PostgreSQL metadata + write activity & outbox
    const deletedStorageKey = await this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const existing = await this.repo.findAttachmentById(
          client,
          tenant.organizationId,
          attachmentId,
        );
        if (!existing) {
          throw new NotFoundError('Attachment not found', 'ATTACHMENT_NOT_FOUND');
        }

        const canDelete =
          existing.uploaded_by_id === tenant.userId ||
          tenant.role === 'OWNER' ||
          tenant.role === 'PROJECT_MANAGER';

        if (!canDelete) {
          throw new ForbiddenError(
            'You do not have permission to delete this attachment',
            'ATTACHMENT_DELETE_FORBIDDEN',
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

        const deleted = await this.repo.deleteAttachmentById(
          client,
          tenant.organizationId,
          attachmentId,
        );
        if (!deleted) {
          throw new NotFoundError('Attachment not found', 'ATTACHMENT_NOT_FOUND');
        }

        await this.repo.insertTaskActivity(client, {
          organizationId: tenant.organizationId,
          taskId: existing.task_id,
          actorId: tenant.userId,
          action: 'ATTACHMENT_DELETED',
          oldValues: {
            attachmentId: existing.id,
            fileName: existing.file_name,
            mimeType: existing.mime_type,
            sizeBytes: existing.size_bytes,
          },
          newValues: null,
          taskVersion: taskRef.version,
          requestId: meta.requestId,
        });

        await this.repo.insertOutboxEvent(client, {
          organizationId: tenant.organizationId,
          eventType: 'attachment.deleted',
          aggregateType: 'attachment',
          aggregateId: existing.id,
          payload: {
            attachmentId: existing.id,
            taskId: existing.task_id,
            projectId: taskRef.project_id,
            organizationId: existing.organization_id,
            actorId: tenant.userId,
            fileName: existing.file_name,
          },
          correlationId: meta.requestId,
          idempotencyKey: `attachment.deleted:${existing.id}`,
        });

        return existing.storage_key;
      },
    );

    // Stage 2: Delete object from MinIO after DB commit; transient errors defer to orphan cleanup
    try {
      await this.storage.deleteObject(deletedStorageKey);
    } catch {
      this.logger?.warn(
        { requestId: meta.requestId, organizationId: tenant.organizationId, attachmentId },
        'Post-delete object storage cleanup failed; deferred to orphan reconciler',
      );
    }
  }

  /**
   * Reconciles unreferenced MinIO objects under `org/<organizationId>/` that
   * have no matching PostgreSQL row in `public.attachments` and are older than
   * `minAgeMs` (grace window prevents removing in-flight uploads).
   */
  public async cleanupOrphanedObjects(
    tenant: TenantContext,
    options: { minAgeMs?: number } = {},
  ): Promise<{ scannedCount: number; deletedCount: number }> {
    assertOrgPermission(tenant.role, 'org:update');

    const minAgeMs = options.minAgeMs ?? 5 * 60_000;
    const cutoffMs = Date.now() - minAgeMs;
    const prefix = `org/${tenant.organizationId}/`;

    // Strictly sequential order: list MinIO objects FIRST, then query PostgreSQL.
    // This prevents a race where an upload commits to PostgreSQL after a DB snapshot
    // but before listObjects finishes, which could otherwise misclassify a live file as orphaned.
    const storedObjects = await this.storage.listObjects(prefix);
    const eligibleCandidates = storedObjects.filter(
      (obj) => obj.key.startsWith(prefix) && obj.lastModified.getTime() <= cutoffMs,
    );

    if (eligibleCandidates.length === 0) {
      return { scannedCount: storedObjects.length, deletedCount: 0 };
    }

    const activeKeys = await this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => this.repo.listOrgStorageKeys(client, tenant.organizationId),
    );

    let deletedCount = 0;
    for (const obj of eligibleCandidates) {
      if (!activeKeys.has(obj.key)) {
        await this.storage.deleteObject(obj.key);
        deletedCount++;
      }
    }

    return { scannedCount: storedObjects.length, deletedCount };
  }
}
