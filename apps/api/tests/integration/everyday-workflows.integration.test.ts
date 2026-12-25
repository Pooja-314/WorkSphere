import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import dotenv from 'dotenv';
import request from 'supertest';
import { parseEnv } from '../../src/config/env.js';
import { createDbPools, type DbPools } from '../../src/db/dbPools.js';
import { createLogger } from '../../src/lib/logger.js';
import { createApp } from '../../src/app.js';
import { MemoryMailer } from '../../src/lib/mailer.js';
import { MemoryObjectStorage } from '../../src/lib/storage.js';
import { hashInvitationToken } from '../../src/modules/invitations/invitation.service.js';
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

describe('Everyday workflows — removing members, task search, analytics dates, file names, profile', () => {
  const env = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_MAX_REQUESTS: '500',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '500',
  });
  const logger = createLogger('silent', 'test');
  const mailer = new MemoryMailer();
  let dbPools: DbPools;
  let app: ReturnType<typeof createApp>;
  const analyticsCalls: Array<{ path: string; body: { tasks: Array<Record<string, unknown>> } }> =
    [];
  const analyticsStub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      analyticsCalls.push({ path: req.url ?? '', body: JSON.parse(raw) });
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    });
  });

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
        throw new Error('REFUSED: Phase 3B tests only target local 127.0.0.1:5432/worksphere');
      }
    }
    await new Promise<void>((resolve) => analyticsStub.listen(0, '127.0.0.1', resolve));
    env.ANALYTICS_SERVICE_URL = `http://127.0.0.1:${(analyticsStub.address() as AddressInfo).port}`;
    dbPools = createDbPools(env);
    app = createApp({ env, dbPools, logger, mailer, storage: new MemoryObjectStorage() });
  });

  afterAll(async () => {
    await dbPools.closeAll();
    await new Promise((resolve) => analyticsStub.close(resolve));
  });

  const base = `/api/v1/organizations/${IDS.orgs.alpha}`;
  const auth = (userId: string): [string, string] => [
    'Authorization',
    `Bearer ${tokenFor(userId)}`,
  ];

  async function createTask(
    body: Record<string, unknown>,
  ): Promise<{ id: string; version: number }> {
    const res = await request(app)
      .post(`${base}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .set(...auth(IDS.users.alphaPm))
      .send(body)
      .expect(201);
    return res.body.task;
  }

  /** Registers a new user and joins them to Acme Alpha through a real invitation. */
  async function joinAlpha(): Promise<{ userId: string; token: string; email: string }> {
    const email = `joiner-${crypto.randomUUID()}@worksphere.local`;
    const registered = await request(app)
      .post('/api/v1/auth/register')
      .send({ email, password: 'A-long-test-password-1', fullName: 'Temporary Joiner' })
      .expect(201);
    const userId = registered.body.user.id as string;
    mailer.clear();
    await request(app)
      .post(`${base}/invitations`)
      .set(...auth(IDS.users.alphaOwner))
      .send({ email, role: 'TEAM_MEMBER' })
      .expect(201);
    const link = /https?:\S+/.exec(mailer.sent[0]!.text)![0];
    const token = registered.body.accessToken as string;
    await request(app)
      .post('/api/v1/invitations/accept')
      .set('Authorization', `Bearer ${token}`)
      .send({ token: new URL(link).searchParams.get('token') })
      .expect(200);
    return { userId, token, email };
  }

  it('lets an owner remove someone who has commented, uploaded and been assigned work', async () => {
    const joiner = await joinAlpha();
    const task = await createTask({ title: 'Offboarding check', assigneeId: joiner.userId });
    const joinerAuth: [string, string] = ['Authorization', `Bearer ${joiner.token}`];
    await request(app)
      .post(`${base}/tasks/${task.id}/comments`)
      .set(...joinerAuth)
      .send({ body: 'Written before leaving' })
      .expect(201);
    await request(app)
      .post(`${base}/tasks/${task.id}/attachments`)
      .set(...joinerAuth)
      .set('Content-Type', 'text/plain')
      .set('X-File-Name', 'handover.txt')
      .send('handover notes')
      .expect(201);

    await request(app)
      .delete(`${base}/members/${joiner.userId}`)
      .set(...auth(IDS.users.alphaOwner))
      .expect(200);

    await request(app)
      .get(`${base}/tasks`)
      .set(...joinerAuth)
      .expect(403);

    const after = await request(app)
      .get(`${base}/tasks/${task.id}`)
      .set(...auth(IDS.users.alphaPm))
      .expect(200);
    expect(after.body.task.assigneeId).toBeNull();
    expect(after.body.task.version).toBe(task.version + 1);

    const comments = await request(app)
      .get(`${base}/tasks/${task.id}/comments`)
      .set(...auth(IDS.users.alphaPm))
      .expect(200);
    expect(comments.body.comments).toHaveLength(1);

    const activity = await request(app)
      .get(`${base}/tasks/${task.id}/activities`)
      .set(...auth(IDS.users.alphaPm))
      .expect(200);
    expect(activity.body.activities[0]).toMatchObject({
      action: 'TASK_ASSIGNED',
      oldValues: { assigneeId: joiner.userId },
      newValues: { assigneeId: null },
      taskVersion: task.version + 1,
    });
  });

  it('lists tasks across projects with open, overdue, assignee and sort filters', async () => {
    const tag = crypto.randomUUID().slice(0, 8);
    const past = '2026-01-01T00:00:00.000Z';
    const low = await createTask({ title: `${tag} low`, priority: 'LOW', dueDate: past });
    const urgent = await createTask({
      title: `${tag} urgent`,
      priority: 'URGENT',
      assigneeId: IDS.users.alphaMember,
    });
    await createTask({ title: `${tag} done`, status: 'DONE', dueDate: past });
    const other = await request(app)
      .post(`${base}/projects/${IDS.projects.alphaInternal}/tasks`)
      .set(...auth(IDS.users.alphaPm))
      .send({ title: `${tag} elsewhere` })
      .expect(201);

    const list = async (query: string): Promise<string[]> => {
      const res = await request(app)
        .get(`${base}/tasks?search=${tag}&${query}`)
        .set(...auth(IDS.users.alphaMember))
        .expect(200);
      return res.body.tasks.map((t: { id: string }) => t.id);
    };

    expect((await list('limit=50')).length).toBe(4);
    expect((await list('state=open')).length).toBe(3);
    expect(await list('state=overdue')).toEqual([low.id]);
    expect(await list(`assigneeId=${IDS.users.alphaMember}`)).toEqual([urgent.id]);
    expect(await list(`projectId=${IDS.projects.alphaInternal}`)).toEqual([other.body.task.id]);
    expect((await list('state=open&sort=priority&order=desc'))[0]).toBe(urgent.id);

    // Another tenant's members get nothing, not an empty list
    await request(app)
      .get(`${base}/tasks`)
      .set(...auth(IDS.users.betaMember))
      .expect(403);
  });

  it('treats % and _ in a search as ordinary characters', async () => {
    const tag = crypto.randomUUID().slice(0, 8);
    await createTask({ title: `${tag} plain` });
    const literal = await createTask({ title: `${tag} 100% ready` });
    const res = await request(app)
      .get(`${base}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .query({ search: `${tag} 100%` })
      .set(...auth(IDS.users.alphaPm))
      .expect(200);
    expect(res.body.tasks.map((t: { id: string }) => t.id)).toEqual([literal.id]);
    const wildcard = await request(app)
      .get(`${base}/projects/${IDS.projects.alphaLaunch}/tasks`)
      .query({ search: `${tag}_plain` })
      .set(...auth(IDS.users.alphaPm))
      .expect(200);
    expect(wildcard.body.tasks).toHaveLength(0);
  });

  it('reports when a task was finished, not when it was last edited', async () => {
    const task = await createTask({ title: 'Completion date check' });
    const done = await request(app)
      .patch(`${base}/tasks/${task.id}`)
      .set(...auth(IDS.users.alphaPm))
      .send({ version: 1, status: 'DONE' })
      .expect(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const edited = await request(app)
      .patch(`${base}/tasks/${task.id}`)
      .set(...auth(IDS.users.alphaPm))
      .send({ version: 2, description: 'Typo fixed after completion' })
      .expect(200);

    analyticsCalls.length = 0;
    await request(app)
      .get(`${base}/analytics/overview`)
      .set(...auth(IDS.users.alphaPm))
      .expect(200);
    const snapshot = analyticsCalls
      .find((c) => c.path.endsWith('/delivery-summary'))!
      .body.tasks.find((t) => t.task_id === task.id)!;
    expect(Date.parse(snapshot.completed_at as string)).toBeLessThan(
      Date.parse(edited.body.task.updatedAt),
    );
    expect(
      Math.abs(Date.parse(snapshot.completed_at as string) - Date.parse(done.body.task.updatedAt)),
    ).toBeLessThan(10);
  });

  it('keeps file names written in any language', async () => {
    const task = await createTask({ title: 'File name check' });
    const name = 'रिपोर्ट 100%.txt';
    const res = await request(app)
      .post(`${base}/tasks/${task.id}/attachments`)
      .set(...auth(IDS.users.alphaPm))
      .set('Content-Type', 'text/plain')
      .set('X-File-Name', encodeURIComponent(name))
      .send('hello')
      .expect(201);
    expect(res.body.attachment.fileName).toBe(name);

    // Path tricks hidden by encoding are still stripped
    const sneaky = await request(app)
      .post(`${base}/tasks/${task.id}/attachments`)
      .set(...auth(IDS.users.alphaPm))
      .set('Content-Type', 'text/plain')
      .set('X-File-Name', '..%2F..%2Fetc%2Fpasswd')
      .send('hello')
      .expect(201);
    expect(sneaky.body.attachment.fileName).toBe('passwd');
  });

  it('lets people change their own name and nothing else', async () => {
    const joiner = await joinAlpha();
    const res = await request(app)
      .patch('/api/v1/auth/me')
      .set('Authorization', `Bearer ${joiner.token}`)
      .send({ fullName: '  Renamed Person ' })
      .expect(200);
    expect(res.body.user).toMatchObject({ id: joiner.userId, fullName: 'Renamed Person' });
    await request(app)
      .patch('/api/v1/auth/me')
      .set('Authorization', `Bearer ${joiner.token}`)
      .send({ fullName: 'Renamed Person', isPlatformAdmin: true })
      .expect(400);
    await request(app).patch('/api/v1/auth/me').send({ fullName: 'Nobody' }).expect(401);
  });

  it('queues the member.invited and member.joined events that webhooks can subscribe to', async () => {
    const joiner = await joinAlpha();
    const events = await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      (client) =>
        client.query<{ event_type: string; payload: Record<string, unknown> }>(
          `SELECT event_type, payload FROM public.outbox_events
           WHERE aggregate_type = 'invitation'
             AND aggregate_id = (
               SELECT aggregate_id FROM public.outbox_events WHERE payload->>'userId' = $1
             )
           ORDER BY created_at`,
          [joiner.userId],
        ),
    );
    expect(events.rows.map((e) => e.event_type)).toEqual(['member.invited', 'member.joined']);
    expect(events.rows[1]!.payload).toMatchObject({ role: 'TEAM_MEMBER', userId: joiner.userId });
  });

  it('does not let a removed member back in through an invitation they never used', async () => {
    const joiner = await joinAlpha();
    // Two invitations can be open at once; this stands in for the one that was never used
    const spareToken = crypto.randomBytes(32).toString('base64url');
    await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      (client) =>
        client.query(
          `INSERT INTO public.invitations
             (organization_id, email, role, token_hash, invited_by_id, expires_at)
           VALUES ($1, $2, 'TEAM_MEMBER', $3, $4, now() + interval '1 day')`,
          [
            IDS.orgs.alpha,
            joiner.email.toUpperCase(),
            hashInvitationToken(spareToken),
            IDS.users.alphaOwner,
          ],
        ),
    );
    await request(app)
      .delete(`${base}/members/${joiner.userId}`)
      .set(...auth(IDS.users.alphaOwner))
      .expect(200);

    await request(app)
      .post('/api/v1/invitations/accept')
      .set('Authorization', `Bearer ${joiner.token}`)
      .send({ token: spareToken })
      .expect(404);
  });

  it('removes a member cleanly while work is being assigned to them', async () => {
    const joiner = await joinAlpha();
    const tasks = await Promise.all(
      Array.from({ length: 6 }, (_, i) => createTask({ title: `Race ${i}` })),
    );
    const [removal, ...assignments] = await Promise.all([
      request(app)
        .delete(`${base}/members/${joiner.userId}`)
        .set(...auth(IDS.users.alphaOwner)),
      ...tasks.map((task) =>
        request(app)
          .patch(`${base}/tasks/${task.id}`)
          .set(...auth(IDS.users.alphaPm))
          .send({ version: task.version, assigneeId: joiner.userId }),
      ),
    ]);
    expect(removal.status).toBe(200);
    expect(assignments.filter((res) => res.status >= 500)).toEqual([]);
  });

  it('sends nothing more on a live stream once its owner is removed', async () => {
    const joiner = await joinAlpha();
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${base}/events/stream`;
      const stream = await fetch(url, { headers: { Authorization: `Bearer ${joiner.token}` } });
      const publish = (type: string) =>
        request(app)
          .post(`${base}/events/publish-test`)
          .set(...auth(IDS.users.alphaPm))
          .send({ type, data: {} })
          .expect(202);
      const received = stream.text();

      await publish('test.before');
      await new Promise((resolve) => setTimeout(resolve, 200));
      await request(app)
        .delete(`${base}/members/${joiner.userId}`)
        .set(...auth(IDS.users.alphaOwner))
        .expect(200);
      await publish('test.after');

      const text = await received; // Resolves because the server closes the stream
      expect(text).toContain('event: test.before');
      expect(text).toContain('event: revoked');
      expect(text).not.toContain('test.after');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.each(['http://127.0.0.1/', 'http://10.0.0.1/', 'http://[::1]/', 'http://localhost/'])(
    'refuses a workflow rule that sends to %s',
    async (targetUrl) => {
      await request(app)
        .post(`${base}/workflows`)
        .set(...auth(IDS.users.alphaOwner))
        .send({
          name: 'Internal address',
          triggerType: 'TASK_CREATED',
          conditions: { match: 'ALL', rules: [] },
          actionType: 'DISPATCH_WEBHOOK',
          actionConfig: { targetUrl, eventName: 'task.created' },
        })
        .expect(400);
    },
  );

  it('says when an invitation was not emailed because the server keeps mail in memory', async () => {
    const res = await request(app)
      .post(`${base}/invitations`)
      .set(...auth(IDS.users.alphaOwner))
      .send({ email: `nomail-${crypto.randomUUID()}@worksphere.local`, role: 'AUDITOR' })
      .expect(201);
    expect(res.body.emailSent).toBe(false);
  });
});
