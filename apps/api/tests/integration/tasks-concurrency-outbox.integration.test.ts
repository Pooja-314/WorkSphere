import path from 'node:path';
import dotenv from 'dotenv';
import request from 'supertest';
import { parseEnv } from '../../src/config/env.js';
import { createDbPools, type DbPools } from '../../src/db/dbPools.js';
import { createLogger } from '../../src/lib/logger.js';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/modules/auth/auth.crypto.js';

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
    betaMember: '10000000-0000-4000-8000-000000000023',
  },
  projects: {
    alphaLaunch: '40000000-0000-4000-8000-000000000001',
    alphaInternal: '40000000-0000-4000-8000-000000000002',
    betaMigration: '40000000-0000-4000-8000-000000000003',
  },
  milestones: {
    alphaLaunchM1: '50000000-0000-4000-8000-000000000001',
    alphaInternalM1: '50000000-0000-4000-8000-000000000002',
  },
  tasks: {
    alphaTask1: '60000000-0000-4000-8000-000000000001',
  },
} as const;

describe('Phase 3B — Live PostgreSQL Tasks, Subtasks, Optimistic Concurrency, Activity & Outbox Suite', () => {
  const env = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_MAX_REQUESTS: '500',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '500',
  });
  const logger = createLogger('silent', 'test');
  let dbPools: DbPools;
  let app: ReturnType<typeof createApp>;

  function tokenFor(userId: string): string {
    return signAccessToken({ userId, isPlatformAdmin: false }, env.JWT_ACCESS_SECRET, '15m').token;
  }

  beforeAll(() => {
    for (const url of [env.DATABASE_URL, env.DATABASE_AUTH_URL, env.DATABASE_PLATFORM_AUDIT_URL]) {
      const parsed = new URL(url);
      if (
        (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') ||
        (parsed.port || '5432') !== '5432' ||
        parsed.pathname !== '/worksphere'
      ) {
        throw new Error('REFUSED: Phase 3B tests only target local 127.0.0.1:5432/worksphere');
      }
    }
    dbPools = createDbPools(env);
    app = createApp({ env, dbPools, logger });
  });

  afterAll(async () => {
    await dbPools.closeAll();
  });

  it('supports Tasks CRUD, pagination, filtering, valid assignment, and activity + outbox writes', async () => {
    const pmTok = tokenFor(IDS.users.alphaPm);
    const memberTok = tokenFor(IDS.users.alphaMember);
    const uniqueSuffix = Date.now().toString(36);
    const dueIso = '2026-12-20T12:00:00.000Z';

    // Create task with valid milestone & same-org assignee
    const createRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({
        title: `Phase3B Task ${uniqueSuffix}`,
        description: 'End-to-end task verification',
        status: 'TODO',
        priority: 'HIGH',
        milestoneId: IDS.milestones.alphaLaunchM1,
        assigneeId: IDS.users.alphaMember,
        dueDate: dueIso,
      })
      .expect(201);

    const taskId = createRes.body.task.id as string;
    expect(createRes.body.task.version).toBe(1);
    expect(createRes.body.task.assigneeId).toBe(IDS.users.alphaMember);
    expect(createRes.body.task.milestoneId).toBe(IDS.milestones.alphaLaunchM1);

    // Retrieve task by ID
    const getRes = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${taskId}`)
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(200);
    expect(getRes.body.task.id).toBe(taskId);
    expect(getRes.body.task.version).toBe(1);

    // Filter & paginate project tasks
    const listRes = await request(app)
      .get(
        `/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks?status=TODO&priority=HIGH&assigneeId=${IDS.users.alphaMember}&milestoneId=${IDS.milestones.alphaLaunchM1}&search=${uniqueSuffix}&dueBefore=2026-12-25T00:00:00.000Z&dueAfter=2026-12-15T00:00:00.000Z&limit=10&offset=0`,
      )
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(200);

    expect(listRes.body.tasks.map((t: { id: string }) => t.id)).toContain(taskId);
    expect(listRes.body.pagination).toEqual({ total: 1, limit: 10, offset: 0 });

    // Update status (v1 -> v2) as TEAM_MEMBER
    const statusRes = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${taskId}`)
      .set('Authorization', `Bearer ${memberTok}`)
      .send({ version: 1, status: 'IN_PROGRESS' })
      .expect(200);
    expect(statusRes.body.task.version).toBe(2);
    expect(statusRes.body.task.status).toBe('IN_PROGRESS');

    // Reassign task (v2 -> v3)
    const assignRes = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${taskId}`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ version: 2, assigneeId: IDS.users.alphaPm })
      .expect(200);
    expect(assignRes.body.task.version).toBe(3);
    expect(assignRes.body.task.assigneeId).toBe(IDS.users.alphaPm);

    // Verify activity timeline via API
    const activitiesRes = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${taskId}/activities?limit=10&offset=0`)
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(200);

    expect(activitiesRes.body.pagination.total).toBe(3);
    const actions = activitiesRes.body.activities.map((a: { action: string }) => a.action);
    expect(actions).toEqual(['TASK_ASSIGNED', 'TASK_STATUS_CHANGED', 'TASK_CREATED']);
    expect(activitiesRes.body.activities[0].taskVersion).toBe(3);
    expect(activitiesRes.body.activities[1].oldValues).toEqual({ status: 'TODO' });
    expect(activitiesRes.body.activities[1].newValues).toEqual({ status: 'IN_PROGRESS' });

    // Verify transactional outbox rows directly in PostgreSQL
    await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      async (client) => {
        const outboxRes = await client.query<{
          event_type: string;
          aggregate_type: string;
          aggregate_id: string;
          status: string;
          attempts: number;
          idempotency_key: string;
          correlation_id: string;
        }>(
          `SELECT event_type, aggregate_type, aggregate_id, status, attempts, idempotency_key, correlation_id
           FROM public.outbox_events
           WHERE organization_id = $1 AND aggregate_id = $2
           ORDER BY created_at ASC`,
          [IDS.orgs.alpha, taskId],
        );

        expect(outboxRes.rows).toHaveLength(3);
        expect(outboxRes.rows.map((r) => r.event_type)).toEqual([
          'task.created',
          'task.status_changed',
          'task.assigned',
        ]);
        expect(outboxRes.rows.map((r) => r.idempotency_key)).toEqual([
          `task.created:${taskId}:v1`,
          `task.status_changed:${taskId}:v2`,
          `task.assigned:${taskId}:v3`,
        ]);
        for (const row of outboxRes.rows) {
          expect(row.aggregate_type).toBe('task');
          expect(row.status).toBe('PENDING');
          expect(row.attempts).toBe(0);
          expect(row.correlation_id).toBeTruthy();
        }
      },
    );

    // Deleting a task with immutable activity history is rejected safely with 409
    const delWithHistoryRes = await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${taskId}`)
      .set('Authorization', `Bearer ${pmTok}`)
      .expect(409);
    expect(delWithHistoryRes.body.error.code).toBe('TASK_HAS_ACTIVITY_HISTORY');
  });

  it('rejects cross-org access, cross-org assignees, cross-project milestones, and enforces AUDITOR read-only', async () => {
    const pmTok = tokenFor(IDS.users.alphaPm);
    const auditorTok = tokenFor(IDS.users.alphaAuditor);
    const betaOwnerTok = tokenFor(IDS.users.betaOwner);

    // Cross-org assignee rejected
    await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({
        title: 'Invalid Cross-Org Assignee',
        assigneeId: IDS.users.betaOwner,
      })
      .expect(400);

    // Cross-project milestone rejected (alphaInternalM1 on alphaLaunch)
    await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({
        title: 'Invalid Cross-Project Milestone',
        milestoneId: IDS.milestones.alphaInternalM1,
      })
      .expect(400);

    // Cross-org user cannot list, read, update, delete, or view activities of Org A tasks
    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set('Authorization', `Bearer ${betaOwnerTok}`)
      .expect(403);

    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}`)
      .set('Authorization', `Bearer ${betaOwnerTok}`)
      .expect(403);

    await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}`)
      .set('Authorization', `Bearer ${betaOwnerTok}`)
      .send({ version: 1, title: 'Hijacked' })
      .expect(403);

    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/activities`)
      .set('Authorization', `Bearer ${betaOwnerTok}`)
      .expect(403);

    // AUDITOR can read tasks & activities, but cannot create, update, or delete
    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .expect(200);

    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .expect(200);

    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/activities`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .expect(200);

    const audCreate = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .send({ title: 'Auditor Attempt' })
      .expect(403);
    expect(audCreate.body.error.code).toBe('INSUFFICIENT_PERMISSIONS');

    await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .send({ version: 1, title: 'Auditor Patch' })
      .expect(403);

    await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .expect(403);
  });

  it('enforces subtask hierarchy, rejects self-parenting, circular hierarchies, max depth, cross-project parents, and parent deletion', async () => {
    const pmTok = tokenFor(IDS.users.alphaPm);

    // Create root -> child -> grandchild (depth 0 -> 1 -> 2)
    const rootRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ title: 'Hierarchy Root' })
      .expect(201);
    const rootId = rootRes.body.task.id as string;

    const childRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ title: 'Hierarchy Child', parentTaskId: rootId })
      .expect(201);
    const childId = childRes.body.task.id as string;
    expect(childRes.body.task.parentTaskId).toBe(rootId);

    const grandChildRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ title: 'Hierarchy Grandchild', parentTaskId: childId })
      .expect(201);
    const grandChildId = grandChildRes.body.task.id as string;

    // Cross-project parent rejected (rootId belongs to alphaLaunch, not alphaInternal)
    await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaInternal}/tasks`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ title: 'Cross-Project Subtask', parentTaskId: rootId })
      .expect(400);

    // Self-parenting rejected
    const selfRes = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${rootId}`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ version: 1, parentTaskId: rootId })
      .expect(400);
    expect(selfRes.body.error.details?.[0]?.code).toBe('TASK_SELF_PARENT_FORBIDDEN');

    // Circular hierarchy rejected (root -> grandchild would create root -> child -> grandchild -> root)
    const cycleRes = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${rootId}`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ version: 1, parentTaskId: grandChildId })
      .expect(400);
    expect(cycleRes.body.error.details?.[0]?.code).toBe('TASK_CIRCULAR_HIERARCHY');

    // Max depth enforcement (depth 3, 4, 5 allowed; depth 6 rejected)
    let parentId = grandChildId; // currently depth 2
    for (let depth = 3; depth <= 5; depth++) {
      const nextRes = await request(app)
        .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
        .set('Authorization', `Bearer ${pmTok}`)
        .send({ title: `Depth ${depth}`, parentTaskId: parentId })
        .expect(201);
      parentId = nextRes.body.task.id as string;
    }

    const tooDeepRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ title: 'Depth 6 Rejected', parentTaskId: parentId })
      .expect(400);
    expect(tooDeepRes.body.error.details?.[0]?.code).toBe('SUBTASK_MAX_DEPTH_EXCEEDED');

    // Deleting a parent with subtasks is blocked with 409 TASK_HAS_SUBTASKS
    const delParentRes = await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${rootId}`)
      .set('Authorization', `Bearer ${pmTok}`)
      .expect(409);
    expect(delParentRes.body.error.code).toBe('TASK_HAS_SUBTASKS');

    // Concurrent reparenting race (A -> B and B -> A simultaneously) must NOT create a cycle
    const taskARes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ title: 'Cycle Race A' })
      .expect(201);
    const taskBRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ title: 'Cycle Race B' })
      .expect(201);
    const taskAId = taskARes.body.task.id as string;
    const taskBId = taskBRes.body.task.id as string;

    const [reparentA, reparentB] = await Promise.all([
      request(app)
        .patch(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${taskAId}`)
        .set('Authorization', `Bearer ${pmTok}`)
        .send({ version: 1, parentTaskId: taskBId }),
      request(app)
        .patch(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${taskBId}`)
        .set('Authorization', `Bearer ${pmTok}`)
        .send({ version: 1, parentTaskId: taskAId }),
    ]);

    const raceStatuses = [reparentA.status, reparentB.status].sort((a, b) => a - b);
    expect(raceStatuses).toEqual([200, 400]);

    const rejected = reparentA.status === 400 ? reparentA : reparentB;
    expect(rejected.body.error.details?.[0]?.code).toBe('TASK_CIRCULAR_HIERARCHY');

    // Verify directly in PostgreSQL that no cycle was created
    await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      async (client) => {
        const rowsRes = await client.query<{ id: string; parent_task_id: string | null }>(
          `SELECT id, parent_task_id FROM public.tasks
           WHERE organization_id = $1 AND id = ANY($2::uuid[])`,
          [IDS.orgs.alpha, [taskAId, taskBId]],
        );
        const byId = new Map(rowsRes.rows.map((r) => [r.id, r.parent_task_id]));
        const hasCycle = byId.get(taskAId) === taskBId && byId.get(taskBId) === taskAId;
        expect(hasCycle).toBe(false);
        expect([byId.get(taskAId), byId.get(taskBId)].filter((p) => p !== null)).toHaveLength(1);
      },
    );
  });

  it('enforces optimistic concurrency on stale version and genuine parallel Promise.all PATCH race against PostgreSQL', async () => {
    const pmTok = tokenFor(IDS.users.alphaPm);
    const memberTok = tokenFor(IDS.users.alphaMember);

    const createRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ title: 'Concurrency Target Task' })
      .expect(201);
    const taskId = createRes.body.task.id as string;

    // Missing version is rejected with 400
    await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${taskId}`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ title: 'Missing Version' })
      .expect(400);

    // True concurrent race: two parallel PATCH requests both claiming version = 1
    const [resA, resB] = await Promise.all([
      request(app)
        .patch(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${taskId}`)
        .set('Authorization', `Bearer ${pmTok}`)
        .set('X-Request-Id', `race-a-${taskId}`)
        .send({ version: 1, title: 'Winner A', status: 'IN_PROGRESS' }),
      request(app)
        .patch(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${taskId}`)
        .set('Authorization', `Bearer ${memberTok}`)
        .set('X-Request-Id', `race-b-${taskId}`)
        .send({ version: 1, title: 'Winner B', status: 'BLOCKED' }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const winner = resA.status === 200 ? resA : resB;
    const loser = resA.status === 409 ? resA : resB;

    expect(winner.body.task.version).toBe(2);
    expect(loser.body.error.code).toBe('VERSION_CONFLICT');
    expect(loser.body.error.details).toEqual([{ expectedVersion: 1, currentVersion: 2 }]);

    const winnerReqId = winner.body.requestId as string;
    const loserReqId = loser.body.error.requestId as string;

    // Sequential stale PATCH with version = 1 also returns 409 VERSION_CONFLICT
    const staleRes = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${taskId}`)
      .set('Authorization', `Bearer ${pmTok}`)
      .set('X-Request-Id', `stale-${taskId}`)
      .send({ version: 1, title: 'Stale Write' })
      .expect(409);
    expect(staleRes.body.error.code).toBe('VERSION_CONFLICT');
    expect(staleRes.body.error.details).toEqual([{ expectedVersion: 1, currentVersion: 2 }]);

    // Verify directly in PostgreSQL: exactly 1 v2 activity & 1 v2 outbox row for winner; 0 for loser/stale
    await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      async (client) => {
        const actRes = await client.query<{ task_version: number; request_id: string }>(
          `SELECT task_version, request_id
           FROM public.task_activities
           WHERE organization_id = $1 AND task_id = $2
           ORDER BY task_version ASC`,
          [IDS.orgs.alpha, taskId],
        );
        expect(actRes.rows).toHaveLength(2); // v1 (create) + v2 (winner)
        expect(actRes.rows[1]?.task_version).toBe(2);
        expect(actRes.rows[1]?.request_id).toBe(winnerReqId);
        expect(actRes.rows.some((r) => r.request_id === loserReqId)).toBe(false);
        expect(actRes.rows.some((r) => r.request_id === `stale-${taskId}`)).toBe(false);

        const outboxRes = await client.query<{ correlation_id: string; idempotency_key: string }>(
          `SELECT correlation_id, idempotency_key
           FROM public.outbox_events
           WHERE organization_id = $1 AND aggregate_id = $2
           ORDER BY created_at ASC`,
          [IDS.orgs.alpha, taskId],
        );
        expect(outboxRes.rows).toHaveLength(2); // v1 (create) + v2 (winner)
        expect(outboxRes.rows[1]?.correlation_id).toBe(winnerReqId);
        expect(outboxRes.rows.some((r) => r.correlation_id === loserReqId)).toBe(false);
        expect(outboxRes.rows.some((r) => r.correlation_id === `stale-${taskId}`)).toBe(false);
      },
    );
  });

  it('protects task_activities as append-only in PostgreSQL and supports clean deletion of activity-free tasks', async () => {
    const pmTok = tokenFor(IDS.users.alphaPm);

    // Verify worksphere_app cannot UPDATE or DELETE task_activities directly
    await expect(
      dbPools.appDb.withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
        async (client) => {
          await client.query(
            `UPDATE public.task_activities SET action = 'TAMPERED' WHERE organization_id = $1`,
            [IDS.orgs.alpha],
          );
        },
      ),
    ).rejects.toThrow();

    await expect(
      dbPools.appDb.withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
        async (client) => {
          await client.query(`DELETE FROM public.task_activities WHERE organization_id = $1`, [
            IDS.orgs.alpha,
          ]);
        },
      ),
    ).rejects.toThrow();

    // Insert an activity-free task directly to verify DELETE path, audit_logs, and task.deleted outbox
    const disposableTaskId = await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      async (client) => {
        const res = await client.query<{ id: string }>(
          `INSERT INTO public.tasks (organization_id, project_id, title, status, priority, version, updated_at)
           VALUES ($1, $2, 'Disposable Activity-Free Task', 'TODO', 'LOW', 1, now())
           RETURNING id`,
          [IDS.orgs.alpha, IDS.projects.alphaLaunch],
        );
        return res.rows[0]!.id;
      },
    );

    const delRes = await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${disposableTaskId}`)
      .set('Authorization', `Bearer ${pmTok}`)
      .expect(200);
    expect(delRes.body.deleted).toBe(true);

    // Verify TASK_DELETED audit log and task.deleted outbox event exist
    await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      async (client) => {
        const auditRes = await client.query<{ action: string }>(
          `SELECT action FROM public.audit_logs
           WHERE organization_id = $1 AND resource_id = $2 AND action = 'TASK_DELETED'`,
          [IDS.orgs.alpha, disposableTaskId],
        );
        expect(auditRes.rows).toHaveLength(1);

        const outboxRes = await client.query<{ event_type: string; idempotency_key: string }>(
          `SELECT event_type, idempotency_key FROM public.outbox_events
           WHERE organization_id = $1 AND aggregate_id = $2 AND event_type = 'task.deleted'`,
          [IDS.orgs.alpha, disposableTaskId],
        );
        expect(outboxRes.rows).toHaveLength(1);
        expect(outboxRes.rows[0]?.idempotency_key).toBe(`task.deleted:${disposableTaskId}:v1`);
      },
    );
  });
});
