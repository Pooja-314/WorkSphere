import path from 'node:path';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import request from 'supertest';
import { parseEnv } from '../../src/config/env.js';
import { createDbPools, type DbPools } from '../../src/db/dbPools.js';
import { createLogger } from '../../src/lib/logger.js';
import {
  createObjectStorage,
  MemoryObjectStorage,
  type ObjectStorage,
} from '../../src/lib/storage.js';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/modules/auth/auth.crypto.js';
import { AttachmentService } from '../../src/modules/attachments/attachment.service.js';
import { AttachmentRepository } from '../../src/modules/attachments/attachment.repository.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

const IDS = {
  orgs: {
    alpha: '20000000-0000-4000-8000-000000000001',
    beta: '20000000-0000-4000-8000-000000000002',
  },
  users: {
    alphaOwner: '10000000-0000-4000-8000-000000000011',
    alphaPm: '10000000-0000-4000-8000-000000000012',
    alphaMember: '10000000-0000-4000-8000-000000000013',
    alphaAuditor: '10000000-0000-4000-8000-000000000014',
    betaOwner: '10000000-0000-4000-8000-000000000021',
  },
  projects: {
    alphaLaunch: '40000000-0000-4000-8000-000000000001',
  },
  tasks: {
    alphaTask1: '60000000-0000-4000-8000-000000000001',
  },
} as const;

describe('Phase 3C — Live PostgreSQL & Local MinIO Comments & Attachments Suite', () => {
  const env = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    ATTACHMENT_MAX_BYTES: '4096',
    RATE_LIMIT_MAX_REQUESTS: '500',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '500',
  });
  const logger = createLogger('silent', 'test');
  let dbPools: DbPools;
  let minioStorage: ObjectStorage;
  let app: ReturnType<typeof createApp>;

  function tokenFor(userId: string): string {
    return signAccessToken({ userId, isPlatformAdmin: false }, env.JWT_ACCESS_SECRET, '15m').token;
  }

  beforeAll(async () => {
    for (const url of [env.DATABASE_URL, env.DATABASE_AUTH_URL, env.DATABASE_PLATFORM_AUDIT_URL]) {
      const parsed = new URL(url);
      if (
        (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') ||
        (parsed.port || '5432') !== '5432' ||
        parsed.pathname !== '/worksphere'
      ) {
        throw new Error('REFUSED: Phase 3C tests only target local 127.0.0.1:5432/worksphere');
      }
    }
    const storageUrl = new URL(env.STORAGE_ENDPOINT);
    if (storageUrl.hostname !== '127.0.0.1' && storageUrl.hostname !== 'localhost') {
      throw new Error('REFUSED: Phase 3C tests only target local MinIO');
    }

    dbPools = createDbPools(env);
    minioStorage = createObjectStorage(env);
    await minioStorage.ensureBucketExists();
    app = createApp({ env, dbPools, logger, storage: minioStorage });
  });

  afterAll(async () => {
    await dbPools.closeAll();
  });

  it('supports Comments CRUD, pagination, author-only edits, cross-tenant & AUDITOR restrictions, and activity + outbox writes', async () => {
    const memberTok = tokenFor(IDS.users.alphaMember);
    const pmTok = tokenFor(IDS.users.alphaPm);
    const auditorTok = tokenFor(IDS.users.alphaAuditor);
    const betaOwnerTok = tokenFor(IDS.users.betaOwner);

    // Create comment as TEAM_MEMBER
    const createRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/comments`)
      .set('Authorization', `Bearer ${memberTok}`)
      .send({ body: 'Initial collaboration note' })
      .expect(201);

    const commentId = createRes.body.comment.id as string;
    expect(createRes.body.comment.authorId).toBe(IDS.users.alphaMember);
    expect(createRes.body.comment.body).toBe('Initial collaboration note');

    // List comments with pagination (AUDITOR allowed read-only)
    const listRes = await request(app)
      .get(
        `/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/comments?limit=25&offset=0`,
      )
      .set('Authorization', `Bearer ${auditorTok}`)
      .expect(200);
    expect(listRes.body.comments.map((c: { id: string }) => c.id)).toContain(commentId);

    // AUDITOR cannot create, update, or delete comments
    await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/comments`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .send({ body: 'Auditor attempt' })
      .expect(403);

    // Non-author (even PROJECT_MANAGER) cannot edit someone else's comment
    const nonAuthorPatch = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/comments/${commentId}`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ body: 'PM overwrite attempt' })
      .expect(403);
    expect(nonAuthorPatch.body.error.code).toBe('COMMENT_AUTHOR_REQUIRED');

    // Author CAN edit their own comment
    const authorPatch = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/comments/${commentId}`)
      .set('Authorization', `Bearer ${memberTok}`)
      .send({ body: 'Updated collaboration note' })
      .expect(200);
    expect(authorPatch.body.comment.body).toBe('Updated collaboration note');

    // Cross-tenant user rejected on list, edit, delete
    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/comments`)
      .set('Authorization', `Bearer ${betaOwnerTok}`)
      .expect(403);
    await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/comments/${commentId}`)
      .set('Authorization', `Bearer ${betaOwnerTok}`)
      .send({ body: 'Cross-tenant hijack' })
      .expect(403);
    await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/comments/${commentId}`)
      .set('Authorization', `Bearer ${betaOwnerTok}`)
      .expect(403);

    // PROJECT_MANAGER can moderate/delete comment
    await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/comments/${commentId}`)
      .set('Authorization', `Bearer ${pmTok}`)
      .expect(200);

    // Verify comment activity & outbox events in PostgreSQL
    await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      async (client) => {
        const outboxRes = await client.query<{ event_type: string }>(
          `SELECT event_type FROM public.outbox_events
           WHERE organization_id = $1 AND aggregate_id = $2
           ORDER BY created_at ASC`,
          [IDS.orgs.alpha, commentId],
        );
        expect(outboxRes.rows.map((r) => r.event_type)).toEqual([
          'comment.created',
          'comment.updated',
          'comment.deleted',
        ]);
      },
    );
  });

  it('uploads, lists, downloads, and safely deletes attachments against live local MinIO and PostgreSQL', async () => {
    const memberTok = tokenFor(IDS.users.alphaMember);
    const auditorTok = tokenFor(IDS.users.alphaAuditor);
    const betaOwnerTok = tokenFor(IDS.users.betaOwner);

    const pdfBytes = Buffer.from(
      '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
      'utf8',
    );

    // Upload PDF with path-traversal filename (must be sanitized and never used as storage key)
    const uploadRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/attachments`)
      .set('Authorization', `Bearer ${memberTok}`)
      .set('Content-Type', 'application/pdf')
      .set('X-File-Name', '../../secret/design-spec.pdf')
      .send(pdfBytes)
      .expect(201);

    const attachment = uploadRes.body.attachment as Record<string, unknown>;
    const attachmentId = attachment.id as string;
    expect(attachment.fileName).toBe('design-spec.pdf');
    expect(attachment.mimeType).toBe('application/pdf');
    expect(attachment.sizeBytes).toBe(pdfBytes.length);
    // Internal storage details must NEVER leak in API responses
    expect(attachment.storageKey).toBeUndefined();
    expect(attachment.bucket).toBeUndefined();

    // Verify random storage key in PostgreSQL and object existence in live local MinIO
    const storageKey = await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      async (client) => {
        const res = await client.query<{ storage_key: string }>(
          `SELECT storage_key FROM public.attachments WHERE organization_id = $1 AND id = $2`,
          [IDS.orgs.alpha, attachmentId],
        );
        return res.rows[0]!.storage_key;
      },
    );
    expect(storageKey).toMatch(
      new RegExp(`^org/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/[0-9a-f-]+$`),
    );
    expect(storageKey).not.toContain('design-spec.pdf');
    expect(await minioStorage.headObject(storageKey)).toBe(true);

    // Also verify application/json attachment bypasses express.json() and preserves raw bytes
    const jsonBytes = Buffer.from(JSON.stringify({ sprint: 3, ok: true }), 'utf8');
    const jsonUploadRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/attachments`)
      .set('Authorization', `Bearer ${memberTok}`)
      .set('Content-Type', 'application/json')
      .set('X-File-Name', 'config.json')
      .send(jsonBytes)
      .expect(201);
    const jsonAttachmentId = jsonUploadRes.body.attachment.id as string;

    // List attachments by task and by project
    const taskListRes = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/attachments`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .expect(200);
    expect(taskListRes.body.attachments.map((a: { id: string }) => a.id)).toContain(attachmentId);

    const projectListRes = await request(app)
      .get(
        `/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/attachments`,
      )
      .set('Authorization', `Bearer ${auditorTok}`)
      .expect(200);
    expect(projectListRes.body.attachments.map((a: { id: string }) => a.id)).toContain(
      attachmentId,
    );

    // Download attachment as authorized tenant member (AUDITOR read-only allowed)
    const downloadRes = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/attachments/${attachmentId}/download`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);

    expect(Buffer.compare(downloadRes.body as Buffer, pdfBytes)).toBe(0);
    expect(downloadRes.headers['content-type']).toContain('application/pdf');
    expect(downloadRes.headers['content-disposition']).toBe(
      'attachment; filename="design-spec.pdf"; filename*=UTF-8\'\'design-spec.pdf',
    );
    expect(downloadRes.headers['x-content-type-options']).toBe('nosniff');
    expect(downloadRes.headers['cache-control']).toBe('private, no-store');

    // Cross-organization download & metadata access rejected
    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/attachments/${attachmentId}`)
      .set('Authorization', `Bearer ${betaOwnerTok}`)
      .expect(403);
    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/attachments/${attachmentId}/download`)
      .set('Authorization', `Bearer ${betaOwnerTok}`)
      .expect(403);

    // AUDITOR cannot upload or delete
    await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/attachments`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .set('Content-Type', 'application/pdf')
      .set('X-File-Name', 'auditor.pdf')
      .send(pdfBytes)
      .expect(403);
    await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/attachments/${attachmentId}`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .expect(403);

    // Delete both attachments and confirm metadata + MinIO objects are removed
    await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/attachments/${attachmentId}`)
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(200);
    await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/attachments/${jsonAttachmentId}`)
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(200);

    expect(await minioStorage.headObject(storageKey)).toBe(false);

    // Subsequent download returns 404
    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/attachments/${attachmentId}/download`)
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(404);
  });

  it('rejects invalid MIME types, disguised signatures, empty files, and oversized uploads', async () => {
    const memberTok = tokenFor(IDS.users.alphaMember);

    // Disallowed MIME type
    await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/attachments`)
      .set('Authorization', `Bearer ${memberTok}`)
      .set('Content-Type', 'application/x-msdownload')
      .set('X-File-Name', 'malware.exe')
      .send(Buffer.from('MZ\x90\x00', 'binary'))
      .expect(400);

    // Disguised executable claiming application/pdf
    const mismatchRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/attachments`)
      .set('Authorization', `Bearer ${memberTok}`)
      .set('Content-Type', 'application/pdf')
      .set('X-File-Name', 'fake.pdf')
      .send(Buffer.from('MZ\x90\x00not-a-pdf', 'binary'))
      .expect(400);
    expect(mismatchRes.body.error.details?.[0]?.code).toBe('MIME_SIGNATURE_MISMATCH');

    // Empty body
    await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/attachments`)
      .set('Authorization', `Bearer ${memberTok}`)
      .set('Content-Type', 'text/plain')
      .set('X-File-Name', 'empty.txt')
      .send(Buffer.alloc(0))
      .expect(400);

    // Oversized file (> ATTACHMENT_MAX_BYTES = 4096)
    const oversized = Buffer.alloc(6000, 0x41);
    const tooLargeRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/attachments`)
      .set('Authorization', `Bearer ${memberTok}`)
      .set('Content-Type', 'text/plain')
      .set('X-File-Name', 'huge.txt')
      .send(oversized)
      .expect(413);
    expect(tooLargeRes.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('handles MinIO upload failure, DB rollback compensating cleanup, and live orphan reconciliation', async () => {
    const memberTok = tokenFor(IDS.users.alphaMember);
    const memStorage = new MemoryObjectStorage();
    const failApp = createApp({ env, dbPools, logger, storage: memStorage });

    // 1. Storage upload failure -> 503 and zero PostgreSQL attachment rows created
    memStorage.failNextPut = true;
    const beforeCount = await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      async (client) => {
        const res = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM public.attachments WHERE organization_id = $1`,
          [IDS.orgs.alpha],
        );
        return Number.parseInt(res.rows[0]?.count ?? '0', 10);
      },
    );

    await request(failApp)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/attachments`)
      .set('Authorization', `Bearer ${memberTok}`)
      .set('Content-Type', 'text/plain')
      .set('X-File-Name', 'will-fail.txt')
      .send(Buffer.from('hello storage failure', 'utf8'))
      .expect(503);

    expect(memStorage.objects.size).toBe(0);
    const afterCount = await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      async (client) => {
        const res = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM public.attachments WHERE organization_id = $1`,
          [IDS.orgs.alpha],
        );
        return Number.parseInt(res.rows[0]?.count ?? '0', 10);
      },
    );
    expect(afterCount).toBe(beforeCount);

    // 2. DB commit failure after MinIO putObject -> compensating delete removes pending object
    const failingRepo = new AttachmentRepository();
    failingRepo.createAttachment = async () => {
      throw new Error('Simulated PostgreSQL failure after object upload');
    };
    const rollbackService = new AttachmentService(
      dbPools,
      memStorage,
      env.ATTACHMENT_MAX_BYTES,
      logger,
      failingRepo,
    );

    await expect(
      rollbackService.uploadAttachment(
        {
          organizationId: IDS.orgs.alpha,
          userId: IDS.users.alphaMember,
          role: 'TEAM_MEMBER',
        },
        IDS.tasks.alphaTask1,
        {
          rawFileName: 'rollback-test.txt',
          rawContentType: 'text/plain',
          body: Buffer.from('should be cleaned up', 'utf8'),
        },
        { requestId: 'req-rollback-test', ipAddress: '127.0.0.1' },
      ),
    ).rejects.toThrow('Simulated PostgreSQL failure');
    expect(memStorage.objects.size).toBe(0);

    // 3. Live local MinIO orphan cleanup respects grace period (protects in-flight uploads)
    //    and removes expired unreferenced objects
    const orphanKey = `org/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/orphan-${crypto.randomUUID()}`;
    await minioStorage.putObject({
      key: orphanKey,
      body: Buffer.from('orphaned-object-bytes', 'utf8'),
      contentType: 'text/plain',
    });
    expect(await minioStorage.headObject(orphanKey)).toBe(true);

    const liveService = new AttachmentService(
      dbPools,
      minioStorage,
      env.ATTACHMENT_MAX_BYTES,
      logger,
    );

    // Within 60s grace window -> must NOT delete fresh (potentially in-flight) object
    const graceResult = await liveService.cleanupOrphanedObjects(
      {
        organizationId: IDS.orgs.alpha,
        userId: IDS.users.alphaOwner,
        role: 'OWNER',
      },
      { minAgeMs: 60_000 },
    );
    expect(graceResult.deletedCount).toBe(0);
    expect(await minioStorage.headObject(orphanKey)).toBe(true);

    // Past grace window (minAgeMs: 0) -> removes unreferenced orphan cleanly
    const cleanupResult = await liveService.cleanupOrphanedObjects(
      {
        organizationId: IDS.orgs.alpha,
        userId: IDS.users.alphaOwner,
        role: 'OWNER',
      },
      { minAgeMs: 0 },
    );

    expect(cleanupResult.deletedCount).toBeGreaterThanOrEqual(1);
    expect(await minioStorage.headObject(orphanKey)).toBe(false);
  });
});
