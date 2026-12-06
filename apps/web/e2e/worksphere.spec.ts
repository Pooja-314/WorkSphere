import { expect, test } from '@playwright/test';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api/v1';

test.describe('WorkSphere E2E critical flows', () => {
  test('validates login form and authenticates into dashboard', async ({ page }) => {
    await page.route(`${API_URL}/auth/refresh`, (route) =>
      route.fulfill({ status: 401, contentType: 'application/json', body: '{}' }),
    );
    await page.route(`${API_URL}/auth/login`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accessToken: 'e2e-token',
          user: {
            id: 'u-owner',
            email: 'owner@acme.test',
            fullName: 'Alice Owner',
            isPlatformAdmin: false,
            isActive: true,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        }),
      }),
    );
    await page.route(`${API_URL}/organizations`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          organizations: [{ id: 'org-1', name: 'Acme Corp', slug: 'acme', role: 'OWNER' }],
        }),
      }),
    );
    await page.route(`${API_URL}/organizations/org-1/**`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ projects: [], workflows: [], unreadCount: 2 }),
      }),
    );

    await page.goto('/login');
    await page.getByRole('button', { name: /sign in/i }).click();
    await expect(page.getByText(/please enter a valid email address/i)).toBeVisible();

    await page.getByLabel(/work email/i).fill('owner@acme.test');
    await page.getByLabel(/password/i).fill('SuperSecretPassword123!');
    await page.getByRole('button', { name: /sign in/i }).click();

    await expect(page).toHaveURL(/\/dashboard/);
    await expect(page.getByText(/welcome back, alice owner/i)).toBeVisible();
    await expect(page.getByTestId('active-role-badge')).toHaveText('OWNER');
  });

  test('creates project and task, and renders 409 optimistic concurrency conflict banner on stale update', async ({
    page,
  }) => {
    await page.route(`${API_URL}/auth/refresh`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accessToken: 'e2e-token',
          user: {
            id: 'u-pm',
            email: 'pm@acme.test',
            fullName: 'Pat Manager',
            isPlatformAdmin: false,
            isActive: true,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        }),
      }),
    );
    await page.route(`${API_URL}/organizations`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          organizations: [
            { id: 'org-1', name: 'Acme Corp', slug: 'acme', role: 'PROJECT_MANAGER' },
          ],
        }),
      }),
    );
    await page.route(`${API_URL}/organizations/org-1/notifications/unread-count`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ unreadCount: 0 }),
      }),
    );
    await page.route(`${API_URL}/organizations/org-1/projects*`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          projects: [
            {
              id: 'proj-1',
              organizationId: 'org-1',
              teamId: null,
              name: 'Apollo Launch',
              description: 'Q4 launch',
              status: 'ACTIVE',
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        }),
      }),
    );
    await page.route(`${API_URL}/organizations/org-1/projects/proj-1/tasks*`, (route) => {
      if (route.request().method() === 'POST') {
        return route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            task: {
              id: 'task-1',
              organizationId: 'org-1',
              projectId: 'proj-1',
              milestoneId: null,
              parentTaskId: null,
              assigneeId: null,
              title: 'Ship E2E suite',
              description: null,
              status: 'TODO',
              priority: 'HIGH',
              dueDate: null,
              version: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          tasks: [
            {
              id: 'task-1',
              organizationId: 'org-1',
              projectId: 'proj-1',
              milestoneId: null,
              parentTaskId: null,
              assigneeId: null,
              title: 'Ship E2E suite',
              description: null,
              status: 'TODO',
              priority: 'HIGH',
              dueDate: null,
              version: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        }),
      });
    });
    await page.route(`${API_URL}/organizations/org-1/tasks/task-1`, (route) =>
      route.fulfill({
        status: 409,
        contentType: 'application/json',
        headers: { 'X-Request-Id': 'req-e2e-409' },
        body: JSON.stringify({
          error: {
            code: 'OPTIMISTIC_CONCURRENCY_CONFLICT',
            message: 'Task version 1 is stale; latest version is 2',
            requestId: 'req-e2e-409',
          },
        }),
      }),
    );

    await page.goto('/tasks');
    await expect(page.getByText('Ship E2E suite')).toBeVisible();

    await page.getByLabel('Status for Ship E2E suite').selectOption('IN_PROGRESS');
    await expect(page.getByTestId('concurrency-conflict-banner')).toBeVisible();
    await expect(page.getByTestId('concurrency-conflict-banner')).toContainText(
      '409 OPTIMISTIC_CONCURRENCY_CONFLICT',
    );
  });

  test('enforces cross-role navigation boundaries for TEAM_MEMBER', async ({ page }) => {
    await page.route(`${API_URL}/auth/refresh`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accessToken: 'e2e-member-token',
          user: {
            id: 'u-member',
            email: 'member@acme.test',
            fullName: 'Sam Member',
            isPlatformAdmin: false,
            isActive: true,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        }),
      }),
    );
    await page.route(`${API_URL}/organizations`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          organizations: [{ id: 'org-1', name: 'Acme Corp', slug: 'acme', role: 'TEAM_MEMBER' }],
        }),
      }),
    );
    await page.route(`${API_URL}/organizations/org-1/**`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ projects: [], unreadCount: 0 }),
      }),
    );

    await page.goto('/dashboard');
    await expect(page.getByRole('link', { name: /audit logs/i })).toHaveCount(0);
    await expect(page.getByRole('link', { name: /webhooks/i })).toHaveCount(0);
    await expect(page.getByRole('link', { name: /platform admin/i })).toHaveCount(0);

    await page.goto('/audit');
    await expect(page.getByText(/access restricted/i)).toBeVisible();
  });
});
