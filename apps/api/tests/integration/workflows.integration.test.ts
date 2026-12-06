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
  },
} as const;

describe('Phase 4C — Live PostgreSQL Workflows CRUD & Executions API Suite', () => {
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
  const cleanupRuleIds: string[] = [];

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
        throw new Error('REFUSED: Phase 4C API tests only target local 127.0.0.1:5432/worksphere');
      }
    }
    dbPools = createDbPools(env);
    app = createApp({ env, dbPools, logger });
  });

  afterAll(async () => {
    await dbPools.appDb
      .withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
        async (client) => {
          for (const id of cleanupRuleIds) {
            await client.query(`DELETE FROM public.workflow_rules WHERE id = $1`, [id]);
          }
        },
      )
      .catch(() => undefined);
    await dbPools.closeAll();
  });

  it('supports Workflows CRUD, strict Zod validation, RBAC, cross-org isolation, audit logs, and execution history', async () => {
    const pmTok = tokenFor(IDS.users.alphaPm);
    const memberTok = tokenFor(IDS.users.alphaMember);
    const auditorTok = tokenFor(IDS.users.alphaAuditor);
    const betaOwnerTok = tokenFor(IDS.users.betaOwner);

    // Create workflow rule as PROJECT_MANAGER
    const createRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/workflows`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({
        name: 'Auto-assign URGENT tasks',
        triggerType: 'TASK_CREATED',
        conditions: {
          match: 'ALL',
          rules: [{ field: 'priority', operator: 'eq', value: 'URGENT' }],
        },
        actionType: 'ASSIGN_USER',
        actionConfig: {
          assigneeId: IDS.users.alphaMember,
          updateStatus: 'IN_PROGRESS',
        },
        isActive: true,
      })
      .expect(201);

    const workflowId = createRes.body.workflow.id as string;
    cleanupRuleIds.push(workflowId);
    expect(createRes.body.workflow.triggerType).toBe('TASK_CREATED');
    expect(createRes.body.workflow.actionType).toBe('ASSIGN_USER');

    // Reject cross-org assigneeId in actionConfig
    await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/workflows`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({
        name: 'Invalid Cross-Org Assignee',
        triggerType: 'TASK_CREATED',
        conditions: { match: 'ALL', rules: [] },
        actionType: 'ASSIGN_USER',
        actionConfig: { assigneeId: IDS.users.betaOwner },
      })
      .expect(400);

    // Reject cloud metadata SSRF URL in DISPATCH_WEBHOOK
    await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/workflows`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({
        name: 'SSRF Metadata Attempt',
        triggerType: 'TASK_STATUS_CHANGED',
        conditions: { match: 'ALL', rules: [] },
        actionType: 'DISPATCH_WEBHOOK',
        actionConfig: {
          targetUrl: 'http://169.254.169.254/latest/meta-data/',
          eventName: 'task.done',
        },
      })
      .expect(400);

    // List & get workflow as AUDITOR (read-only allowed)
    const listRes = await request(app)
      .get(
        `/api/v1/organizations/${IDS.orgs.alpha}/workflows?triggerType=TASK_CREATED&isActive=true`,
      )
      .set('Authorization', `Bearer ${auditorTok}`)
      .expect(200);
    expect(listRes.body.workflows.map((w: { id: string }) => w.id)).toContain(workflowId);

    const getRes = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/workflows/${workflowId}`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .expect(200);
    expect(getRes.body.workflow.id).toBe(workflowId);

    // Executions list endpoint works for AUDITOR
    const execListRes = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/workflows/${workflowId}/executions`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .expect(200);
    expect(execListRes.body.executions).toEqual([]);

    // AUDITOR and TEAM_MEMBER denied write operations
    await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/workflows/${workflowId}`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .send({ isActive: false })
      .expect(403);
    await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/workflows`)
      .set('Authorization', `Bearer ${memberTok}`)
      .send({
        name: 'Member Attempt',
        triggerType: 'TASK_CREATED',
        conditions: { match: 'ALL', rules: [] },
        actionType: 'ASSIGN_USER',
        actionConfig: { assigneeId: IDS.users.alphaMember },
      })
      .expect(403);

    // Cross-org access denied
    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/workflows`)
      .set('Authorization', `Bearer ${betaOwnerTok}`)
      .expect(403);

    // Update & delete as PROJECT_MANAGER
    const patchRes = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/workflows/${workflowId}`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ name: 'Auto-assign URGENT (Paused)', isActive: false })
      .expect(200);
    expect(patchRes.body.workflow.isActive).toBe(false);

    await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/workflows/${workflowId}`)
      .set('Authorization', `Bearer ${pmTok}`)
      .expect(200);

    // Verify transactional audit logs were written
    await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      async (client) => {
        const res = await client.query<{ action: string }>(
          `SELECT action FROM public.audit_logs
           WHERE organization_id = $1 AND resource_type = 'workflow_rule' AND resource_id = $2
           ORDER BY created_at ASC`,
          [IDS.orgs.alpha, workflowId],
        );
        expect(res.rows.map((r) => r.action)).toEqual([
          'WORKFLOW_RULE_CREATED',
          'WORKFLOW_RULE_UPDATED',
          'WORKFLOW_RULE_DELETED',
        ]);
      },
    );
  });
});
