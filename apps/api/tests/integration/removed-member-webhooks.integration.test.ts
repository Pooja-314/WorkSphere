import '../../../../tests/support/integration.js';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { parseEnv } from '../../src/config/env.js';
import { createDbPools, type DbPools } from '../../src/db/dbPools.js';
import { createLogger } from '../../src/lib/logger.js';
import { signAccessToken } from '../../src/modules/auth/auth.crypto.js';

const ORG = '20000000-0000-4000-8000-000000000001';
const OWNER = '10000000-0000-4000-8000-000000000011';
const LEAVER = '10000000-0000-4000-8000-000000000023'; // Beta member, added to Alpha per test
const BASE = `/api/v1/organizations/${ORG}`;

describe('Webhooks of a member who loses access', () => {
  const env = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_MAX_REQUESTS: '500',
  });
  let dbPools: DbPools;
  let app: ReturnType<typeof createApp>;

  const asOwner = async <T>(sql: string, params: unknown[]): Promise<T[]> =>
    (
      await dbPools.appDb.withTenantTx({ organizationId: ORG, userId: OWNER }, (c) =>
        c.query(sql, params),
      )
    ).rows as T[];

  const api = (userId: string, method: 'post' | 'patch' | 'delete', url: string, body?: object) =>
    request(app)
      [method](url)
      .set(
        'Authorization',
        `Bearer ${signAccessToken({ userId, isPlatformAdmin: false }, env.JWT_ACCESS_SECRET, '15m').token}`,
      )
      .send(body);

  const createEndpoint = async (userId: string): Promise<string> => {
    const res = await api(userId, 'post', `${BASE}/webhooks`, {
      name: 'Access loss test',
      url: 'https://hooks.example.com/a',
      subscribedEvents: ['task.created'],
    });
    expect(res.status).toBe(201);
    return res.body.endpoint.id;
  };
  const createRule = async (userId: string, action: object): Promise<string> => {
    const res = await api(userId, 'post', `${BASE}/workflows`, {
      name: 'Access loss test',
      triggerType: 'TASK_CREATED',
      ...action,
    });
    expect(res.status).toBe(201);
    return (res.body.workflow ?? res.body).id;
  };
  const webhookAction = {
    actionType: 'DISPATCH_WEBHOOK',
    actionConfig: { targetUrl: 'https://hooks.example.com/r', eventName: 'x' },
  };
  const isActive = async (table: 'webhook_endpoints' | 'workflow_rules', id: string) =>
    (
      await asOwner<{ is_active: boolean }>(`SELECT is_active FROM public.${table} WHERE id = $1`, [
        id,
      ])
    )[0]!.is_active;

  beforeAll(() => {
    dbPools = createDbPools(env);
    app = createApp({ env, dbPools, logger: createLogger('silent', 'test') });
  });

  beforeEach(() =>
    asOwner(
      `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
       VALUES ($1, $2, 'PROJECT_MANAGER', now())
       ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [ORG, LEAVER],
    ),
  );

  afterEach(async () => {
    await asOwner(
      `UPDATE public.webhook_endpoints SET is_active = false, deleted_at = now()
       WHERE organization_id = $1 AND name = 'Access loss test' AND deleted_at IS NULL`,
      [ORG],
    );
    await asOwner(
      `DELETE FROM public.workflow_rules WHERE organization_id = $1 AND name = 'Access loss test'`,
      [ORG],
    );
    await asOwner(`DELETE FROM public.memberships WHERE organization_id = $1 AND user_id = $2`, [
      ORG,
      LEAVER,
    ]);
  });

  afterAll(() => dbPools.closeAll());

  it.each([
    ['is removed', () => api(OWNER, 'delete', `${BASE}/members/${LEAVER}`)],
    ['leaves', () => api(LEAVER, 'post', `${BASE}/leave`)],
    [
      'is no longer a manager',
      () => api(OWNER, 'patch', `${BASE}/members/${LEAVER}`, { role: 'TEAM_MEMBER' }),
    ],
  ])('switches off only their outside addresses when the member %s', async (_name, lose) => {
    const theirs = await createEndpoint(LEAVER);
    const theirRule = await createRule(LEAVER, webhookAction);
    const internalRule = await createRule(LEAVER, {
      actionType: 'SEND_NOTIFICATION',
      actionConfig: { recipientUserId: OWNER, title: 'T', body: 'B' },
    });
    const ownersEndpoint = await createEndpoint(OWNER);

    expect((await lose()).status).toBe(200);

    expect(await isActive('webhook_endpoints', theirs)).toBe(false);
    expect(await isActive('workflow_rules', theirRule)).toBe(false);
    expect(await isActive('workflow_rules', internalRule)).toBe(true);
    expect(await isActive('webhook_endpoints', ownersEndpoint)).toBe(true);

    const [audit] = await asOwner<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM public.audit_logs
       WHERE organization_id = $1 AND action LIKE 'MEMBERSHIP_%' ORDER BY created_at DESC LIMIT 1`,
      [ORG],
    );
    expect(audit!.metadata).toMatchObject({
      disabledWebhookIds: [theirs],
      disabledWorkflowRuleIds: [theirRule],
    });
  });

  it('covers an endpoint of the owner that the member pointed at another address', async () => {
    const id = await createEndpoint(OWNER);
    await api(LEAVER, 'patch', `${BASE}/webhooks/${id}`, { url: 'https://other.example.com/b' });
    await api(OWNER, 'delete', `${BASE}/members/${LEAVER}`);
    expect(await isActive('webhook_endpoints', id)).toBe(false);
  });

  it('leaves responsibility alone when the member only renames an endpoint', async () => {
    const id = await createEndpoint(OWNER);
    await api(LEAVER, 'patch', `${BASE}/webhooks/${id}`, {
      name: 'Access loss test',
      url: 'https://hooks.example.com/a',
      isActive: true,
    });
    await api(OWNER, 'delete', `${BASE}/members/${LEAVER}`);
    expect(await isActive('webhook_endpoints', id)).toBe(true);
  });

  it('lets an owner take over a switched-off endpoint and rule', async () => {
    const id = await createEndpoint(LEAVER);
    const ruleId = await createRule(LEAVER, webhookAction);
    await api(OWNER, 'delete', `${BASE}/members/${LEAVER}`);
    await api(OWNER, 'patch', `${BASE}/webhooks/${id}`, { isActive: true });
    await api(OWNER, 'patch', `${BASE}/workflows/${ruleId}`, { isActive: true });
    for (const [table, rowId] of [
      ['webhook_endpoints', id],
      ['workflow_rules', ruleId],
    ]) {
      const [row] = await asOwner(
        `SELECT is_active, authorized_by_id FROM public.${table} WHERE id = $1`,
        [rowId],
      );
      expect(row).toEqual({ is_active: true, authorized_by_id: OWNER });
    }
  });
});
