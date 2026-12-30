import path from 'node:path';
import { readFileSync } from 'node:fs';
import dotenv from 'dotenv';
import request from 'supertest';
import { parseEnv } from '../../src/config/env.js';
import { createDbPools, type DbPools } from '../../src/db/dbPools.js';
import { createLogger } from '../../src/lib/logger.js';
import { createObjectStorage } from '../../src/lib/storage.js';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/modules/auth/auth.crypto.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

/** Ids from prisma/seed-constants.ts */
const IDS = {
  users: {
    alphaOwner: '10000000-0000-4000-8000-000000000011',
    alphaMember: '10000000-0000-4000-8000-000000000013',
    betaOwner: '10000000-0000-4000-8000-000000000021',
  },
  orgs: {
    alpha: '20000000-0000-4000-8000-000000000001',
    beta: '20000000-0000-4000-8000-000000000002',
  },
  teams: { alphaEng: '30000000-0000-4000-8000-000000000001' },
  projects: { alphaLaunch: '40000000-0000-4000-8000-000000000001' },
  milestones: { alphaLaunchM1: '50000000-0000-4000-8000-000000000001' },
  tasks: { alphaTask1: '60000000-0000-4000-8000-000000000001' },
  invitations: { alphaValid: '70000000-0000-4000-8000-000000000001' },
};

/** Every organization-scoped operation in the published API, so new endpoints are covered as they are documented. */
const spec = readFileSync(
  path.resolve(process.cwd(), '../../docs/openapi/worksphere-api.openapi.yaml'),
  'utf8',
);
const operations: Array<[string, string]> = [];
let currentPath = '';
for (const line of spec.split('\n')) {
  currentPath = /^ {2}(\/\S+):/.exec(line)?.[1] ?? currentPath;
  const method = /^ {4}(get|post|put|patch|delete):/.exec(line)?.[1];
  if (method && currentPath.includes('{orgId}')) operations.push([method, currentPath]);
}

/** Real ids that belong to organization Alpha. */
const alphaIds: Record<string, string> = {
  teamId: IDS.teams.alphaEng,
  projectId: IDS.projects.alphaLaunch,
  milestoneId: IDS.milestones.alphaLaunchM1,
  taskId: IDS.tasks.alphaTask1,
  invitationId: IDS.invitations.alphaValid,
  userId: IDS.users.alphaMember,
};

describe('Tenant isolation: organization Beta against organization Alpha', () => {
  const env = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_MAX_REQUESTS: '5000',
  });
  let dbPools: DbPools;
  let app: ReturnType<typeof createApp>;
  const tokenFor = (userId: string): string =>
    signAccessToken({ userId, isPlatformAdmin: false }, env.JWT_ACCESS_SECRET, '15m').token;
  const alphaOwner = tokenFor(IDS.users.alphaOwner);
  const betaOwner = tokenFor(IDS.users.betaOwner);

  const url = (template: string, orgId: string): string =>
    template.replace(/\{(\w+)\}/g, (_match, name: string) =>
      name === 'orgId' ? orgId : (alphaIds[name] ?? '99999999-0000-4000-8000-000000000999'),
    );
  const send = (method: string, target: string, token?: string) => {
    const call = request(app)[method as 'get'](target);
    return token ? call.set('Authorization', `Bearer ${token}`) : call;
  };

  beforeAll(async () => {
    dbPools = createDbPools(env);
    const storage = createObjectStorage(env);
    await storage.ensureBucketExists();
    app = createApp({ env, dbPools, logger: createLogger('silent', 'test'), storage });
  });
  afterAll(async () => {
    await dbPools.closeAll();
  });

  it('finds the documented operations', () => {
    expect(operations.length).toBeGreaterThan(50);
  });

  it.each(operations)(
    'API: %s %s refuses the owner of another organization',
    async (method, template) => {
      const anonymous = await send(method, url(template, IDS.orgs.alpha));
      expect(anonymous.status).toBe(401);
      const outsider = await send(method, url(template, IDS.orgs.alpha), betaOwner);
      expect([403, 404]).toContain(outsider.status);
    },
  );

  it.each([
    ['get', '/teams/{teamId}'],
    ['delete', '/teams/{teamId}'],
    ['get', '/projects/{projectId}'],
    ['delete', '/projects/{projectId}'],
    ['get', '/tasks/{taskId}'],
    ['get', '/tasks/{taskId}/comments'],
    ['get', '/tasks/{taskId}/attachments'],
    ['delete', '/invitations/{invitationId}'],
  ])("API: %s %s hides Alpha's record behind Beta's own organization id", async (method, tail) => {
    const res = await send(
      method,
      url(`/api/v1/organizations/{orgId}${tail}`, IDS.orgs.beta),
      betaOwner,
    );
    expect(res.status).toBe(404);
  });

  it('Database: as Beta, unfiltered queries return no Alpha row and an update changes none', async () => {
    await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.beta, userId: IDS.users.betaOwner },
      async (client) => {
        for (const table of [
          'projects',
          'tasks',
          'teams',
          'attachments',
          'audit_logs',
          'task_activities',
        ]) {
          const rows = await client.query(`SELECT organization_id FROM public.${table}`);
          expect(rows.rows.filter((r) => r.organization_id !== IDS.orgs.beta)).toEqual([]);
        }
        const update = await client.query(
          `UPDATE public.tasks SET title = 'stolen' WHERE id = $1`,
          [IDS.tasks.alphaTask1],
        );
        expect(update.rowCount).toBe(0);
      },
    );
  });

  it('Object storage: a file is reachable only through its own organization', async () => {
    const secret = 'alpha-only file contents';
    const created = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/tasks/${IDS.tasks.alphaTask1}/attachments`)
      .set('Authorization', `Bearer ${alphaOwner}`)
      .set('Content-Type', 'text/plain')
      .set('X-File-Name', 'isolation.txt')
      .send(secret);
    expect(created.status).toBe(201);
    const id = created.body.attachment.id as string;
    const download = (org: string) => `/api/v1/organizations/${org}/attachments/${id}/download`;
    try {
      expect((await send('get', download(IDS.orgs.alpha), alphaOwner)).status).toBe(200);
      expect((await send('get', download(IDS.orgs.alpha), betaOwner)).status).toBe(403);
      expect((await send('get', download(IDS.orgs.beta), betaOwner)).status).toBe(404);

      const key = await dbPools.appDb.withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
        async (c) => {
          const r = await c.query('SELECT storage_key FROM public.attachments WHERE id = $1', [id]);
          return r.rows[0].storage_key as string;
        },
      );
      expect(key).toContain(IDS.orgs.alpha);
      const direct = await fetch(`${env.STORAGE_ENDPOINT}/${env.STORAGE_BUCKET}/${key}`);
      expect(direct.status).toBe(403);
      expect(await direct.text()).not.toContain(secret);
    } finally {
      await send('delete', `/api/v1/organizations/${IDS.orgs.alpha}/attachments/${id}`, alphaOwner);
    }
  });

  it('Administration: an organization owner cannot read the platform audit log', async () => {
    expect((await send('get', '/api/v1/platform/audit-logs', betaOwner)).status).toBe(403);
  });
});
