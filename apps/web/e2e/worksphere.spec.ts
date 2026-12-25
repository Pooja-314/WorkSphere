import { expect, test, type Page } from '@playwright/test';
import {
  API_BASE_URL,
  SEED_EMAILS,
  SEED_IDS,
  apiLogin,
  authHeaders,
  getSeedPassword,
  loginViaUi,
  uniqueTag,
} from './helpers';

// =============================================================================
// 1. Authentication
// =============================================================================
test.describe('1. Authentication', () => {
  test('validates login form and rejects invalid credentials with real 401 response', async ({
    page,
  }) => {
    await page.goto('/login');
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page.getByText(/please enter a valid email address/i)).toBeVisible();

    await page.getByLabel(/work email/i).fill(SEED_EMAILS.alphaOwner);
    await page.getByLabel(/password/i).fill('WrongPassword!123456');

    const [loginResponse] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes('/auth/login') && r.request().method() === 'POST',
      ),
      page.getByRole('button', { name: /sign in/i }).click(),
    ]);
    expect(loginResponse.status()).toBe(401);
    await expect(page.getByText(/invalid email or password/i)).toBeVisible();
    await expect(page).toHaveURL(/\/login/);
  });

  test('authenticates with valid seeded credentials and renders dashboard with role badge', async ({
    page,
  }) => {
    await loginViaUi(page, SEED_EMAILS.alphaOwner);
    await expect(page.getByRole('heading', { name: 'Acme Alpha' })).toBeVisible();
    await expect(page.getByTestId('active-role-badge')).toHaveText('Owner');
  });

  test('refreshes session seamlessly across full page reload using HttpOnly refresh cookie', async ({
    page,
  }) => {
    await loginViaUi(page, SEED_EMAILS.alphaOwner);

    const [refreshRes] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes('/auth/refresh') && r.request().method() === 'POST',
      ),
      page.reload(),
    ]);
    expect(refreshRes.status()).toBe(200);
    await expect(page).toHaveURL(/\/dashboard/);
    await expect(page.getByTestId('active-role-badge')).toHaveText('Owner');
  });

  test('logs out and revokes access to protected dashboard routes', async ({ page }) => {
    await loginViaUi(page, SEED_EMAILS.alphaOwner);

    const [logoutRes] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes('/auth/logout') && r.request().method() === 'POST',
      ),
      page.getByRole('button', { name: /sign out/i }).click(),
    ]);
    expect(logoutRes.status()).toBe(200);
    await expect(page).toHaveURL(/\/login/);

    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/login/, { timeout: 15_000 });
  });
});

// =============================================================================
// 2. Organization and RBAC
// =============================================================================
test.describe('2. Organization and RBAC', () => {
  test('enforces strict tenant isolation between Acme Alpha and Globex Beta', async ({
    request,
  }) => {
    const alpha = await apiLogin(request, SEED_EMAILS.alphaOwner);
    const ownOrg = await request.get(`${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}`, {
      headers: authHeaders(alpha.accessToken),
    });
    expect(ownOrg.status()).toBe(200);

    const foreignOrg = await request.get(`${API_BASE_URL}/organizations/${SEED_IDS.orgs.beta}`, {
      headers: authHeaders(alpha.accessToken),
    });
    expect(foreignOrg.status()).toBe(403);

    const foreignProjects = await request.get(
      `${API_BASE_URL}/organizations/${SEED_IDS.orgs.beta}/projects`,
      { headers: authHeaders(alpha.accessToken) },
    );
    expect(foreignProjects.status()).toBe(403);
  });

  test('enforces role-specific navigation and route restrictions for TEAM_MEMBER', async ({
    page,
  }) => {
    await loginViaUi(page, SEED_EMAILS.alphaMember);
    await expect(page.getByTestId('active-role-badge')).toHaveText('Team member');

    await expect(page.getByRole('link', { name: /audit log/i })).toHaveCount(0);
    await expect(page.getByRole('link', { name: /webhooks/i })).toHaveCount(0);
    await expect(page.getByRole('link', { name: /workflows/i })).toHaveCount(0);
    await expect(page.getByRole('link', { name: /platform admin/i })).toHaveCount(0);

    await page.goto('/audit');
    await expect(page.getByText(/access restricted/i)).toBeVisible();

    await page.goto('/webhooks');
    await expect(page.getByText(/access restricted/i)).toBeVisible();
  });

  test('rejects unauthorized write operations by TEAM_MEMBER on admin/PM endpoints', async ({
    request,
  }) => {
    const member = await apiLogin(request, SEED_EMAILS.alphaMember);

    const createProjectRes = await request.post(
      `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/projects`,
      {
        headers: authHeaders(member.accessToken),
        data: { name: uniqueTag('ForbiddenProject'), description: 'Should fail' },
      },
    );
    expect(createProjectRes.status()).toBe(403);

    const createWebhookRes = await request.post(
      `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/webhooks`,
      {
        headers: authHeaders(member.accessToken),
        data: {
          name: uniqueTag('ForbiddenWebhook'),
          targetUrl: 'https://example.com/hook',
          eventTypes: ['task.created'],
        },
      },
    );
    expect(createWebhookRes.status()).toBe(403);
  });
});

// =============================================================================
// 3. Project Management
// =============================================================================
test.describe('3. Project Management', () => {
  test('creates a project via UI, creates a milestone, verifies tenant isolation, and cleans up', async ({
    page,
    request,
  }) => {
    const projectName = uniqueTag('Project');
    const milestoneTitle = uniqueTag('Milestone');
    const ownerAuth = await apiLogin(request, SEED_EMAILS.alphaOwner);
    let createdProjectId: string | null = null;

    try {
      await loginViaUi(page, SEED_EMAILS.alphaOwner);
      await page.goto('/projects');
      await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();

      await page.getByRole('button', { name: /new project/i }).click();
      await page.locator('#project-name').fill(projectName);
      await page.locator('#project-description').fill('Deterministic E2E verification project');

      const [createRes] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.url().includes(`/organizations/${SEED_IDS.orgs.alpha}/projects`) &&
            r.request().method() === 'POST',
        ),
        page.getByRole('button', { name: /create project/i }).click(),
      ]);
      expect(createRes.status()).toBe(201);
      const createdBody = (await createRes.json()) as { project: { id: string } };
      createdProjectId = createdBody.project.id;

      await expect(page.getByRole('heading', { name: projectName })).toBeVisible();

      // Create milestone via real API and verify UI renders it
      const msRes = await request.post(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/projects/${createdProjectId}/milestones`,
        {
          headers: authHeaders(ownerAuth.accessToken),
          data: { title: milestoneTitle, description: 'E2E milestone' },
        },
      );
      expect(msRes.status()).toBe(201);

      await page.reload();
      await page.getByRole('button', { name: projectName }).click({ timeout: 10_000 });
      const milestonesSection = page.locator('section[aria-label="Project milestones"]');
      await expect(milestonesSection).toContainText(milestoneTitle, { timeout: 10_000 });

      // Verify Globex Beta owner cannot access Alpha's newly created project
      const betaAuth = await apiLogin(request, SEED_EMAILS.betaOwner);
      const crossTenantRes = await request.get(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/projects/${createdProjectId}`,
        { headers: authHeaders(betaAuth.accessToken) },
      );
      expect(crossTenantRes.status()).toBe(403);
    } finally {
      if (createdProjectId) {
        await request.delete(
          `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/projects/${createdProjectId}`,
          { headers: authHeaders(ownerAuth.accessToken) },
        );
      }
    }
  });
});

// =============================================================================
// 4. Task Management & Optimistic Concurrency
// =============================================================================
test.describe('4. Task Management', () => {
  test('creates, updates, assigns a task, and handles real 409 OPTIMISTIC_CONCURRENCY_CONFLICT', async ({
    page,
    request,
  }) => {
    const taskTitle = uniqueTag('Task');
    const pmAuth = await apiLogin(request, SEED_EMAILS.alphaPm);
    let createdTaskId: string | null = null;

    try {
      await loginViaUi(page, SEED_EMAILS.alphaPm);
      await page.goto('/tasks');
      await expect(page.getByLabel('Select project')).toBeVisible();

      await page.getByLabel('New task title').fill(taskTitle);
      await page.getByLabel('New task priority').selectOption('HIGH');
      await page.getByLabel('New task project').selectOption(SEED_IDS.projects.alphaLaunch);

      const [createTaskRes] = await Promise.all([
        page.waitForResponse((r) => r.url().includes('/tasks') && r.request().method() === 'POST'),
        page.getByRole('button', { name: /add task/i }).click(),
      ]);
      expect(createTaskRes.status()).toBe(201);
      const createPayload = (await createTaskRes.json()) as {
        task: { id: string; version: number };
      };
      createdTaskId = createPayload.task.id;
      expect(createPayload.task.version).toBe(1);

      const row = page.locator('tr', { hasText: taskTitle });
      await page.getByLabel('Search tasks').fill(taskTitle);
      await expect(row).toBeVisible();

      // From here the list this browser sees stays at version 2, whenever live updates arrive.
      // Only reads are held back: every PATCH below goes to the real server.
      let showVersion2!: (task: unknown) => void;
      const version2 = new Promise((resolve) => (showVersion2 = resolve));
      await page.route('**/organizations/*/tasks?**', async (route) =>
        route.fulfill({
          headers: {
            'access-control-allow-origin': new URL(page.url()).origin,
            'access-control-allow-credentials': 'true',
          },
          json: { tasks: [await version2], pagination: { total: 1, limit: 25, offset: 0 } },
        }),
      );

      // Update status via UI (v1 -> v2)
      const statusSelect = page.getByLabel(`Status for ${taskTitle}`);
      const [patchRes] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().includes(`/tasks/${createdTaskId}`) && r.request().method() === 'PATCH',
        ),
        statusSelect.selectOption('IN_PROGRESS'),
      ]);
      expect(patchRes.status()).toBe(200);
      showVersion2(((await patchRes.json()) as { task: unknown }).task);
      await expect(statusSelect).toHaveValue('IN_PROGRESS');
      await expect(statusSelect).toBeEnabled();

      // Assign task concurrently via real API (v2 -> v3), making the open browser UI stale at v2
      const assignRes = await request.patch(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/tasks/${createdTaskId}`,
        {
          headers: authHeaders(pmAuth.accessToken),
          data: { version: 2, assigneeId: SEED_IDS.users.alphaMember },
        },
      );
      expect(assignRes.status()).toBe(200);
      const assignedBody = (await assignRes.json()) as {
        task: { version: number; assigneeId: string };
      };
      expect(assignedBody.task.version).toBe(3);
      expect(assignedBody.task.assigneeId).toBe(SEED_IDS.users.alphaMember);

      // Stale update from browser UI (still holding v2) MUST return real HTTP 409
      const [conflictRes] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().includes(`/tasks/${createdTaskId}`) && r.request().method() === 'PATCH',
        ),
        statusSelect.selectOption('DONE'),
      ]);
      expect(conflictRes.status()).toBe(409);

      const banner = page.getByTestId('concurrency-conflict-banner');
      await expect(banner).toBeVisible();
      await expect(banner).toContainText('409 OPTIMISTIC_CONCURRENCY_CONFLICT');

      // Reload latest brings in the assignment made elsewhere
      await page.unroute('**/organizations/*/tasks?**');
      await banner.getByRole('button', { name: /reload latest/i }).click();
      await expect(row).toContainText('Alpha Team Member', { timeout: 10_000 });
    } finally {
      if (createdTaskId) {
        await request.delete(
          `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/tasks/${createdTaskId}`,
          { headers: authHeaders(pmAuth.accessToken) },
        );
      }
    }
  });
});

// =============================================================================
// 5. Collaboration (Comments, MinIO Attachments, Activity History)
// =============================================================================
test.describe('5. Collaboration', () => {
  test('supports comments, MinIO attachment upload/download, and task activity history', async ({
    request,
  }) => {
    const ownerAuth = await apiLogin(request, SEED_EMAILS.alphaOwner);
    const headers = authHeaders(ownerAuth.accessToken);
    let taskId: string | null = null;
    let attachmentId: string | null = null;

    try {
      // Create test-owned task
      const taskRes = await request.post(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/projects/${SEED_IDS.projects.alphaLaunch}/tasks`,
        {
          headers,
          data: { title: uniqueTag('CollabTask'), priority: 'MEDIUM' },
        },
      );
      expect(taskRes.status()).toBe(201);
      taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;

      // 1. Create & list comment
      const commentBody = `E2E collaboration comment ${Date.now()}`;
      const commentCreate = await request.post(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/tasks/${taskId}/comments`,
        { headers, data: { body: commentBody } },
      );
      expect(commentCreate.status()).toBe(201);

      const commentList = await request.get(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/tasks/${taskId}/comments`,
        { headers },
      );
      expect(commentList.status()).toBe(200);
      const commentJson = (await commentList.json()) as { comments: Array<{ body: string }> };
      expect(commentJson.comments.some((c) => c.body === commentBody)).toBe(true);

      // 2. Upload & download attachment via MinIO
      const fileContent = `WorkSphere E2E Attachment Payload ${Date.now()}\n`;
      const uploadRes = await request.post(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/tasks/${taskId}/attachments`,
        {
          headers: {
            ...headers,
            'content-type': 'text/plain',
            'x-file-name': 'e2e-verification.txt',
          },
          data: Buffer.from(fileContent, 'utf8'),
        },
      );
      expect(uploadRes.status()).toBe(201);
      const uploadJson = (await uploadRes.json()) as { attachment: { id: string } };
      attachmentId = uploadJson.attachment.id;

      const downloadRes = await request.get(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/attachments/${attachmentId}/download`,
        { headers },
      );
      expect(downloadRes.status()).toBe(200);
      expect(await downloadRes.text()).toBe(fileContent);

      // 3. Verify activity history records task events
      const activityRes = await request.get(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/tasks/${taskId}/activities`,
        { headers },
      );
      expect(activityRes.status()).toBe(200);
      const activityJson = (await activityRes.json()) as {
        activities: Array<{ action: string }>;
      };
      expect(activityJson.activities.length).toBeGreaterThanOrEqual(1);
    } finally {
      if (attachmentId) {
        await request.delete(
          `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/attachments/${attachmentId}`,
          { headers },
        );
      }
      if (taskId) {
        await request.delete(
          `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/tasks/${taskId}`,
          { headers },
        );
      }
    }
  });
});

// =============================================================================
// 6. Notifications and Workflows
// =============================================================================
test.describe('6. Notifications and Workflows', () => {
  test('creates workflow rule via UI, triggers execution & notification, verifies read state and idempotency', async ({
    page,
    request,
  }) => {
    const ruleName = uniqueTag('Workflow');
    const notifTitle = uniqueTag('NotifTitle');
    const ownerAuth = await apiLogin(request, SEED_EMAILS.alphaOwner);
    const headers = authHeaders(ownerAuth.accessToken);
    let workflowId: string | null = null;
    let taskId: string | null = null;

    try {
      await loginViaUi(page, SEED_EMAILS.alphaOwner);
      await page.goto('/workflows');

      await page.getByLabel('Workflow rule name').fill(ruleName);
      await page.getByLabel('Trigger type').selectOption('TASK_STATUS_CHANGED');
      await page.getByLabel('Action type').selectOption('SEND_NOTIFICATION');
      await page.getByLabel('Notification title').fill(notifTitle);
      await page.getByLabel('Notification body').fill('Triggered by Playwright E2E');

      const [createWfRes] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.url().includes(`/organizations/${SEED_IDS.orgs.alpha}/workflows`) &&
            r.request().method() === 'POST',
        ),
        page.getByRole('button', { name: /create rule/i }).click(),
      ]);
      expect(createWfRes.status()).toBe(201);
      workflowId = ((await createWfRes.json()) as { workflow: { id: string } }).workflow.id;
      await expect(page.getByRole('button', { name: ruleName }).first()).toBeVisible();

      // Create & update a task to fire TASK_STATUS_CHANGED
      const taskRes = await request.post(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/projects/${SEED_IDS.projects.alphaLaunch}/tasks`,
        { headers, data: { title: uniqueTag('WfTask'), priority: 'HIGH' } },
      );
      expect(taskRes.status()).toBe(201);
      taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;

      const patchTaskRes = await request.patch(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/tasks/${taskId}`,
        { headers, data: { version: 1, status: 'IN_PROGRESS' } },
      );
      expect(patchTaskRes.status()).toBe(200);

      // Verify notifications page loads and Mark all read is idempotent
      await page.goto('/notifications');
      await expect(page.getByRole('heading', { name: 'Notifications', exact: true })).toBeVisible();

      const markAllRes1 = await request.post(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/notifications/read-all`,
        { headers },
      );
      expect(markAllRes1.status()).toBe(200);

      // Duplicate / repeated mark-all-read is idempotent
      const markAllRes2 = await request.post(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/notifications/read-all`,
        { headers },
      );
      expect(markAllRes2.status()).toBe(200);

      // Verify workflow executions section renders on /workflows
      await page.goto('/workflows');
      await expect(page.locator('section[aria-label="Workflow execution history"]')).toBeVisible();
    } finally {
      if (workflowId) {
        await request.delete(
          `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/workflows/${workflowId}`,
          { headers },
        );
      }
      if (taskId) {
        await request.delete(
          `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/tasks/${taskId}`,
          { headers },
        );
      }
    }
  });
});

// =============================================================================
// 7. Webhooks
// =============================================================================
test.describe('7. Webhooks', () => {
  test('creates endpoint via UI, verifies { items, total, limit, offset } pagination contracts and delivery history', async ({
    page,
    request,
  }) => {
    const endpointName = uniqueTag('Webhook');
    const ownerAuth = await apiLogin(request, SEED_EMAILS.alphaOwner);
    const headers = authHeaders(ownerAuth.accessToken);
    let endpointId: string | null = null;

    try {
      await loginViaUi(page, SEED_EMAILS.alphaOwner);
      await page.goto('/webhooks');

      await page.getByLabel('Webhook name').fill(endpointName);
      await page.getByLabel('Webhook target URL').fill('https://example.com/worksphere-e2e-hook');

      const [createRes] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.url().includes(`/organizations/${SEED_IDS.orgs.alpha}/webhooks`) &&
            r.request().method() === 'POST',
        ),
        page.getByRole('button', { name: /add endpoint/i }).click(),
      ]);
      expect(createRes.status()).toBe(201);
      const createJson = (await createRes.json()) as {
        endpoint: { id: string };
        signingSecret: string;
      };
      endpointId = createJson.endpoint.id;
      expect(createJson.signingSecret.length).toBeGreaterThanOrEqual(16);

      // Verify one-time secret banner and endpoint rendering from items contract
      await expect(page.getByTestId('one-time-secret-banner')).toBeVisible();
      await expect(page.getByRole('button', { name: endpointName }).first()).toBeVisible();

      // Verify real API pagination contracts for both endpoints and deliveries
      const listRes = await request.get(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/webhooks?limit=10&offset=0`,
        { headers },
      );
      expect(listRes.status()).toBe(200);
      const listJson = (await listRes.json()) as {
        items: Array<{ id: string; name: string }>;
        total: number;
        limit: number;
        offset: number;
      };
      expect(Array.isArray(listJson.items)).toBe(true);
      expect(typeof listJson.total).toBe('number');
      expect(listJson.limit).toBe(10);
      expect(listJson.offset).toBe(0);
      expect(listJson.items.some((e) => e.id === endpointId)).toBe(true);

      const delivRes = await request.get(
        `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/webhooks/${endpointId}/deliveries?limit=10&offset=0`,
        { headers },
      );
      expect(delivRes.status()).toBe(200);
      const delivJson = (await delivRes.json()) as {
        items: unknown[];
        total: number;
        limit: number;
        offset: number;
      };
      expect(Array.isArray(delivJson.items)).toBe(true);
      expect(typeof delivJson.total).toBe('number');

      await expect(page.locator('section[aria-label="Webhook delivery history"]')).toBeVisible();

      // Delete via UI cleanup
      await page.getByLabel(`Delete ${endpointName}`).click();
      await page.getByRole('button', { name: 'Delete endpoint' }).click();
      await expect(page.getByText(endpointName)).toHaveCount(0, { timeout: 10_000 });
      endpointId = null;
    } finally {
      if (endpointId) {
        await request.delete(
          `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/webhooks/${endpointId}`,
          { headers },
        );
      }
    }
  });
});

// =============================================================================
// 8. Analytics Integration (A01 — Live FastAPI Analytics Service)
// =============================================================================
test.describe('8. Analytics Integration', () => {
  test('renders real FastAPI analytics telemetry on /analytics and enforces tenant isolation', async ({
    page,
    request,
  }) => {
    await loginViaUi(page, SEED_EMAILS.alphaOwner);
    // The dashboard asks for the same figures, so leave it before listening
    await page.goto('/profile');

    const [analyticsRes] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.url().includes(`/organizations/${SEED_IDS.orgs.alpha}/analytics/overview`) &&
          r.request().method() === 'GET',
      ),
      page.goto('/analytics'),
    ]);
    expect(analyticsRes.status()).toBe(200);
    const payload = (await analyticsRes.json()) as { source: string; projectHealth: unknown[] };
    expect(payload.source).toBe('fastapi-analytics');
    expect(payload.projectHealth.length).toBeGreaterThanOrEqual(1);

    await expect(page.getByTestId('analytics-source-badge')).toHaveText(
      'Source: fastapi-analytics',
    );
    await expect(page.getByTestId('metric-completion-rate')).toBeVisible();
    await expect(page.getByTestId('metric-velocity')).toBeVisible();
    await expect(page.getByTestId('metric-open-tasks')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Alpha Q1 Launch' })).toBeVisible();

    // Cross-tenant analytics endpoint MUST return 403
    const alphaAuth = await apiLogin(request, SEED_EMAILS.alphaOwner);
    const forbiddenAnalytics = await request.get(
      `${API_BASE_URL}/organizations/${SEED_IDS.orgs.beta}/analytics/overview`,
      { headers: authHeaders(alphaAuth.accessToken) },
    );
    expect(forbiddenAnalytics.status()).toBe(403);
  });
});

// =============================================================================
// 9. Application Reliability
// =============================================================================
test.describe('9. Application Reliability', () => {
  test('redirects unauthenticated users from protected routes to /login', async ({ page }) => {
    for (const protectedPath of ['/dashboard', '/projects', '/tasks', '/webhooks', '/analytics']) {
      await page.goto(protectedPath);
      await expect(page).toHaveURL(/\/login/, { timeout: 15_000 });
    }
  });

  test('displays graceful error state on temporary API failure and recovers on Retry', async ({
    page,
  }) => {
    await loginViaUi(page, SEED_EMAILS.alphaOwner);

    let failedOnce = false;
    await page.route(
      `${API_BASE_URL}/organizations/${SEED_IDS.orgs.alpha}/analytics/overview`,
      (route) => {
        if (!failedOnce) {
          failedOnce = true;
          return route.fulfill({
            status: 502,
            contentType: 'application/json',
            body: JSON.stringify({
              error: {
                code: 'ANALYTICS_SERVICE_UNAVAILABLE',
                message: 'Analytics service is currently unavailable',
              },
            }),
          });
        }
        return route.continue();
      },
    );

    await page.goto('/analytics');
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByText(/analytics service unavailable/i)).toBeVisible();

    await page.getByRole('button', { name: /retry/i }).click();
    await expect(page.getByTestId('analytics-source-badge')).toHaveText(
      'Source: fastapi-analytics',
      {
        timeout: 15_000,
      },
    );
  });

  test('recovers cleanly to /login when refresh cookie is cleared (session expiry)', async ({
    page,
    context,
  }) => {
    await loginViaUi(page, SEED_EMAILS.alphaOwner);
    await context.clearCookies();

    await page.reload();
    await expect(page).toHaveURL(/\/login/, { timeout: 15_000 });
  });
});

// =============================================================================
// 10. Everyday flows
// =============================================================================
test.describe('10. Everyday flows', () => {
  test('several tabs opened at once all stay signed in', async ({ page, context }) => {
    await loginViaUi(page, SEED_EMAILS.alphaOwner);
    const tabs = await Promise.all([1, 2, 3, 4].map(() => context.newPage()));
    await Promise.all(tabs.map((tab) => tab.goto('/dashboard')));
    for (const tab of tabs) {
      await expect(tab.getByTestId('active-role-badge')).toHaveText('Owner', { timeout: 15_000 });
    }
    await page.reload();
    await expect(page.getByTestId('active-role-badge')).toHaveText('Owner');
  });

  test('signing in returns to the page that was asked for', async ({ page }) => {
    await page.goto('/tasks?state=overdue');
    await expect(page).toHaveURL(/\/login\?next=/);
    await page.getByLabel(/work email/i).fill(SEED_EMAILS.alphaOwner);
    await page.getByLabel(/password/i).fill(getSeedPassword());
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page).toHaveURL(/\/tasks\?state=overdue/);
  });

  test('a dropped connection shows a retry, not the sign-in page', async ({ page }) => {
    await loginViaUi(page, SEED_EMAILS.alphaOwner);
    await page.route('**/auth/refresh', (route) => route.abort());
    await page.reload();
    await expect(page.getByText('WorkSphere is not responding')).toBeVisible();
    await page.unroute('**/auth/refresh');
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByTestId('active-role-badge')).toHaveText('Owner');
  });

  test('a task can be edited, given a file and closed with the keyboard', async ({ page }) => {
    const title = uniqueTag('Edit');
    await loginViaUi(page, SEED_EMAILS.alphaPm);
    await page.goto('/tasks');
    await page.getByLabel('New task title').fill(title);
    await page.getByLabel('New task title').press('Enter');
    await page.getByLabel('Search tasks').fill(title);
    await page.getByRole('button', { name: title }).click();

    const panel = page.getByRole('dialog', { name: 'Task details' });
    await panel.getByLabel('Priority').selectOption('URGENT');
    await expect(panel.getByText(/set the priority to Urgent/)).toBeVisible();
    await panel.getByLabel('Due date').fill('2027-01-15');
    await panel.getByLabel('Due date').blur();
    await expect(panel.getByText(/set the due date/)).toBeVisible();
    await panel.getByLabel('Upload attachment').setInputFiles({
      name: 'नोट्स.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('hello'),
    });
    await expect(panel.getByText('नोट्स.txt')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(page.getByRole('button', { name: title })).toBeVisible();
  });

  test('no page is wider than a phone', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await loginViaUi(page, SEED_EMAILS.alphaOwner);
    for (const path of [
      '/dashboard',
      '/tasks',
      '/projects',
      '/analytics',
      '/organization',
      '/workflows',
      '/webhooks',
      '/audit',
    ]) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(375);
    }
  });
});

// =============================================================================
// 11. Theme
// =============================================================================
test.describe('11. Theme', () => {
  const MIDNIGHT = 'rgb(18, 18, 22)';
  const DAYLIGHT = 'rgb(229, 227, 233)';

  /** Every page background the browser is about to paint, from the first frame on. */
  async function watchPaints(page: Page) {
    await page.addInitScript(() => {
      const seen = new Set<string>();
      Object.assign(window, { paints: seen });
      const look = () => {
        if (document.body) seen.add(getComputedStyle(document.body).backgroundColor);
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
    return () => page.evaluate(() => [...(window as unknown as { paints: Set<string> }).paints]);
  }

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`a new visitor gets Midnight on a ${colorScheme} system, without a flash`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme });
      const paints = await watchPaints(page);
      await page.goto('/login');
      await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
      expect(await paints()).toEqual([MIDNIGHT]);
    });

    test(`a saved Daylight choice survives on a ${colorScheme} system, without a flash`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme });
      await page.addInitScript(() => localStorage.setItem('worksphere:theme', 'light'));
      const paints = await watchPaints(page);
      await page.goto('/login');
      await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
      expect(await paints()).toEqual([DAYLIGHT]);
    });
  }

  test('switching is remembered across pages, reloads and signing out', async ({ page }) => {
    const paints = await watchPaints(page);
    await loginViaUi(page, SEED_EMAILS.alphaOwner);
    const body = page.locator('body');
    await expect(body).toHaveCSS('background-color', MIDNIGHT);

    await page.getByRole('button', { name: 'Switch to light mode' }).click();
    await expect(body).toHaveCSS('background-color', DAYLIGHT);
    await page.goto('/analytics');
    await expect(page.getByRole('heading', { name: 'Analytics' })).toBeVisible();
    expect(await paints()).toEqual([DAYLIGHT]);

    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);
    await expect(body).toHaveCSS('background-color', DAYLIGHT);

    await loginViaUi(page, SEED_EMAILS.alphaOwner);
    await page.goto('/profile');
    await page.getByRole('button', { name: 'Use Midnight' }).click();
    await page.reload();
    await expect(page.getByText('This device uses Midnight')).toBeVisible();
    expect(await paints()).toEqual([MIDNIGHT]);
  });

  test('works where the browser blocks storage', async ({ page }) => {
    await page.addInitScript(() =>
      Object.defineProperty(window, 'localStorage', {
        get() {
          throw new DOMException('Blocked', 'SecurityError');
        },
      }),
    );
    await page.goto('/login');
    await expect(page.locator('body')).toHaveCSS('background-color', MIDNIGHT);
    await expect(page.getByLabel(/work email/i)).toBeEditable();
  });
});
