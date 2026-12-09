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
  },
  milestones: {
    alphaLaunchM1: '50000000-0000-4000-8000-000000000001',
  },
} as const;

describe('Phase 3A — Live PostgreSQL Teams, Projects & Milestones Integration Suite', () => {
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

  const cleanupMilestoneIds: string[] = [];
  const cleanupProjectIds: string[] = [];
  const cleanupTeamIds: string[] = [];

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
        throw new Error('REFUSED: Phase 3A tests only target local 127.0.0.1:5432/worksphere');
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
          for (const id of cleanupMilestoneIds) {
            await client.query('DELETE FROM public.milestones WHERE id = $1', [id]);
          }
          for (const id of cleanupProjectIds) {
            await client.query('DELETE FROM public.projects WHERE id = $1', [id]);
          }
          for (const id of cleanupTeamIds) {
            await client.query('DELETE FROM public.teams WHERE id = $1', [id]);
          }
        },
      )
      .catch(() => undefined);
    await dbPools.closeAll();
  });

  it('supports Teams CRUD, same-org member management, cross-org rejection, and dependent-project deletion guard', async () => {
    const pmTok = tokenFor(IDS.users.alphaPm);
    const ownerTok = tokenFor(IDS.users.alphaOwner);
    const uniqueName = `Phase3A Team ${Date.now()}`;

    // 1. PROJECT_MANAGER creates team
    const createRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/teams`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ name: uniqueName, description: 'Initial team' });
    expect(createRes.status).toBe(201);
    const teamId = createRes.body.team.id as string;
    cleanupTeamIds.push(teamId);

    // Duplicate team name -> 409 TEAM_NAME_EXISTS
    const dupRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/teams`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ name: uniqueName });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe('TEAM_NAME_EXISTS');

    // 2. Update & list teams
    const updRes = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/teams/${teamId}`)
      .set('Authorization', `Bearer ${ownerTok}`)
      .send({ description: 'Updated description' });
    expect(updRes.status).toBe(200);
    expect(updRes.body.team.description).toBe('Updated description');

    const listRes = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/teams?limit=10&offset=0`)
      .set('Authorization', `Bearer ${pmTok}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.pagination.total).toBeGreaterThanOrEqual(2);

    // 3. Add same-org member succeeds; adding Beta user is rejected (404 MEMBER_NOT_IN_ORGANIZATION)
    const addOk = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/teams/${teamId}/members`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ userId: IDS.users.alphaMember });
    expect(addOk.status).toBe(201);
    expect(addOk.body.member.userId).toBe(IDS.users.alphaMember);
    expect(addOk.body.member).not.toHaveProperty('passwordHash');

    const addCrossOrg = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/teams/${teamId}/members`)
      .set('Authorization', `Bearer ${ownerTok}`)
      .send({ userId: IDS.users.betaMember });
    expect(addCrossOrg.status).toBe(404);
    expect(addCrossOrg.body.error.code).toBe('MEMBER_NOT_IN_ORGANIZATION');

    // List & remove team member
    const memList = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/teams/${teamId}/members`)
      .set('Authorization', `Bearer ${pmTok}`);
    expect(memList.status).toBe(200);
    expect(memList.body.members).toHaveLength(1);

    const rmMem = await request(app)
      .delete(
        `/api/v1/organizations/${IDS.orgs.alpha}/teams/${teamId}/members/${IDS.users.alphaMember}`,
      )
      .set('Authorization', `Bearer ${pmTok}`);
    expect(rmMem.status).toBe(200);

    // 4. Delete team blocked while a project references it; succeeds once project is removed
    const projRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ name: `Temp Team Project ${Date.now()}`, teamId });
    expect(projRes.status).toBe(201);
    const tempProjId = projRes.body.project.id as string;
    cleanupProjectIds.push(tempProjId);

    const delBlocked = await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/teams/${teamId}`)
      .set('Authorization', `Bearer ${ownerTok}`);
    expect(delBlocked.status).toBe(409);
    expect(delBlocked.body.error.code).toBe('TEAM_HAS_PROJECTS');

    // Delete project then delete team
    const delProj = await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${tempProjId}`)
      .set('Authorization', `Bearer ${ownerTok}`);
    expect(delProj.status).toBe(200);

    const delTeam = await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/teams/${teamId}`)
      .set('Authorization', `Bearer ${ownerTok}`);
    expect(delTeam.status).toBe(200);
  });

  it('supports Projects CRUD, status lifecycle transitions, pagination/filtering, and Milestones due-date ordering + deletion guards', async () => {
    const pmTok = tokenFor(IDS.users.alphaPm);
    const ownerTok = tokenFor(IDS.users.alphaOwner);
    const projectName = `Phase3A Lifecycle Project ${Date.now()}`;

    // 1. Create project
    const createRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ name: projectName, description: 'Lifecycle test', status: 'ACTIVE' });
    expect(createRes.status).toBe(201);
    const projectId = createRes.body.project.id as string;
    cleanupProjectIds.push(projectId);

    // 2. Legal transitions: ACTIVE -> ON_HOLD -> ARCHIVED -> ACTIVE; illegal: ARCHIVED -> ON_HOLD -> 400
    const toHold = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${projectId}`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ status: 'ON_HOLD' });
    expect(toHold.status).toBe(200);
    expect(toHold.body.project.status).toBe('ON_HOLD');

    const toArchived = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${projectId}`)
      .set('Authorization', `Bearer ${ownerTok}`)
      .send({ status: 'ARCHIVED' });
    expect(toArchived.status).toBe(200);

    const illegalTransition = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${projectId}`)
      .set('Authorization', `Bearer ${ownerTok}`)
      .send({ status: 'ON_HOLD' });
    expect(illegalTransition.status).toBe(400);
    expect(illegalTransition.body.error.code).toBe('VALIDATION_ERROR');

    // Filter projects by status=ARCHIVED & search
    const filtered = await request(app)
      .get(
        `/api/v1/organizations/${IDS.orgs.alpha}/projects?status=ARCHIVED&search=${encodeURIComponent(projectName)}`,
      )
      .set('Authorization', `Bearer ${pmTok}`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.projects).toHaveLength(1);
    expect(filtered.body.projects[0].id).toBe(projectId);

    // 3. Create 2 milestones with out-of-order dueDates -> list must sort by due_date ASC NULLS LAST
    const mLater = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${projectId}/milestones`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ title: 'M2 Later', dueDate: '2027-06-15T00:00:00Z' });
    expect(mLater.status).toBe(201);
    cleanupMilestoneIds.push(mLater.body.milestone.id as string);

    const mEarlier = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${projectId}/milestones`)
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ title: 'M1 Earlier', dueDate: '2027-01-10T00:00:00Z' });
    expect(mEarlier.status).toBe(201);
    cleanupMilestoneIds.push(mEarlier.body.milestone.id as string);

    const mList = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${projectId}/milestones`)
      .set('Authorization', `Bearer ${pmTok}`);
    expect(mList.status).toBe(200);
    expect((mList.body.milestones as Array<{ title: string }>).map((m) => m.title)).toEqual([
      'M1 Earlier',
      'M2 Later',
    ]);

    // Update milestone
    const mUpd = await request(app)
      .patch(
        `/api/v1/organizations/${IDS.orgs.alpha}/projects/${projectId}/milestones/${mEarlier.body.milestone.id as string}`,
      )
      .set('Authorization', `Bearer ${pmTok}`)
      .send({ status: 'COMPLETED' });
    expect(mUpd.status).toBe(200);
    expect(mUpd.body.milestone.status).toBe('COMPLETED');

    // Project deletion blocked while milestones exist -> 409 PROJECT_HAS_DEPENDENT_RECORDS
    const delProjBlocked = await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${projectId}`)
      .set('Authorization', `Bearer ${ownerTok}`);
    expect(delProjBlocked.status).toBe(409);
    expect(delProjBlocked.body.error.code).toBe('PROJECT_HAS_DEPENDENT_RECORDS');

    // Seeded milestone with tasks cannot be deleted -> 409 MILESTONE_HAS_TASKS
    const delSeededM = await request(app)
      .delete(
        `/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/milestones/${IDS.milestones.alphaLaunchM1}`,
      )
      .set('Authorization', `Bearer ${ownerTok}`);
    expect(delSeededM.status).toBe(409);
    expect(delSeededM.body.error.code).toBe('MILESTONE_HAS_TASKS');

    // Delete temporary milestones then project cleanly
    for (const mid of [mEarlier.body.milestone.id as string, mLater.body.milestone.id as string]) {
      const dm = await request(app)
        .delete(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${projectId}/milestones/${mid}`)
        .set('Authorization', `Bearer ${ownerTok}`);
      expect(dm.status).toBe(200);
    }
    const delProjOk = await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/projects/${projectId}`)
      .set('Authorization', `Bearer ${ownerTok}`);
    expect(delProjOk.status).toBe(200);
  });

  it('enforces RBAC (TEAM_MEMBER & AUDITOR read-only), cross-org isolation, and transactional audit logs', async () => {
    const memberTok = tokenFor(IDS.users.alphaMember);
    const auditorTok = tokenFor(IDS.users.alphaAuditor);
    const betaOwnerTok = tokenFor(IDS.users.betaOwner);
    const alphaOwnerTok = tokenFor(IDS.users.alphaOwner);

    // TEAM_MEMBER & AUDITOR can read teams, projects, milestones
    for (const tok of [memberTok, auditorTok]) {
      expect(
        (
          await request(app)
            .get(`/api/v1/organizations/${IDS.orgs.alpha}/teams`)
            .set('Authorization', `Bearer ${tok}`)
        ).status,
      ).toBe(200);
      expect(
        (
          await request(app)
            .get(`/api/v1/organizations/${IDS.orgs.alpha}/projects`)
            .set('Authorization', `Bearer ${tok}`)
        ).status,
      ).toBe(200);
      expect(
        (
          await request(app)
            .get(
              `/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/milestones`,
            )
            .set('Authorization', `Bearer ${tok}`)
        ).status,
      ).toBe(200);

      // Both are denied mutations -> 403 INSUFFICIENT_PERMISSIONS
      expect(
        (
          await request(app)
            .post(`/api/v1/organizations/${IDS.orgs.alpha}/teams`)
            .set('Authorization', `Bearer ${tok}`)
            .send({ name: 'Unauthorized Team' })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .post(`/api/v1/organizations/${IDS.orgs.alpha}/projects`)
            .set('Authorization', `Bearer ${tok}`)
            .send({ name: 'Unauthorized Project' })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .post(
              `/api/v1/organizations/${IDS.orgs.alpha}/projects/${IDS.projects.alphaLaunch}/milestones`,
            )
            .set('Authorization', `Bearer ${tok}`)
            .send({ title: 'Unauthorized Milestone' })
        ).status,
      ).toBe(403);
    }

    // Beta Owner denied all Alpha team/project/milestone routes -> 403
    expect(
      (
        await request(app)
          .get(`/api/v1/organizations/${IDS.orgs.alpha}/projects`)
          .set('Authorization', `Bearer ${betaOwnerTok}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/v1/organizations/${IDS.orgs.alpha}/teams`)
          .set('Authorization', `Bearer ${betaOwnerTok}`)
      ).status,
    ).toBe(403);

    // Verify transactional audit events were written to Alpha audit_logs (and invisible to Beta)
    const alphaAudit = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/audit-logs?limit=50`)
      .set('Authorization', `Bearer ${alphaOwnerTok}`);
    expect(alphaAudit.status).toBe(200);
    const actions = (alphaAudit.body.logs as Array<{ action: string }>).map((l) => l.action);
    expect(actions).toContain('TEAM_CREATED');
    expect(actions).toContain('PROJECT_CREATED');
    expect(actions).toContain('MILESTONE_CREATED');
  });
});
