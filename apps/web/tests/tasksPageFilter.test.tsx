import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TasksPage from '@/app/(dashboard)/tasks/page';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import {
  getTaskStatusStorageKey,
  parseTaskStatusFilter,
  readSavedStatusFilter,
  writeSavedStatusFilter,
} from '@/lib/taskFilterPersistence';

let currentSearchParams = new URLSearchParams();
const updateUrlFromNav = (url: string) => {
  const queryIndex = url.indexOf('?');
  currentSearchParams = new URLSearchParams(queryIndex >= 0 ? url.slice(queryIndex + 1) : '');
};
const replaceMock = vi.fn(updateUrlFromNav);
const pushMock = vi.fn(updateUrlFromNav);

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    replace: replaceMock,
    push: pushMock,
  }),
  usePathname: () => '/tasks',
  useSearchParams: () => currentSearchParams,
}));

vi.mock('@/lib/authContext', () => ({
  useAuth: vi.fn(),
}));

const ORG_A_ID = '20000000-0000-4000-8000-000000000001';
const ORG_B_ID = '20000000-0000-4000-8000-000000000002';
const PROJECT_ID = '30000000-0000-4000-8000-000000000001';

const MOCK_PROJECT = {
  id: PROJECT_ID,
  organizationId: ORG_A_ID,
  teamId: null,
  name: 'Core Project',
  description: null,
  status: 'ACTIVE' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function mockOrgAuth(orgId: string, name = 'Acme Alpha') {
  vi.mocked(useAuth).mockReturnValue({
    user: {
      id: '10000000-0000-4000-8000-000000000001',
      email: 'owner@acme.test',
      fullName: 'Alice Owner',
      isPlatformAdmin: false,
      isActive: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    organizations: [{ id: orgId, name, slug: 'acme-alpha', role: 'OWNER' }],
    activeOrganization: { id: orgId, name, slug: 'acme-alpha', role: 'OWNER' },
    activeRole: 'OWNER',
    isLoading: false,
    isAuthenticated: true,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    createOrganization: vi.fn(),
    switchOrganization: vi.fn(),
    refreshSession: vi.fn(),
    sessionError: null,
    reloadOrganizations: vi.fn().mockResolvedValue(undefined),
    updateProfile: vi.fn(),
  });
}

function renderTasksPage(existingQueryClient?: QueryClient) {
  const queryClient =
    existingQueryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TasksPage />
      </QueryClientProvider>,
    ),
  };
}

describe('TasksPage status filter persistence', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    currentSearchParams = new URLSearchParams();
    replaceMock.mockClear();
    pushMock.mockClear();
    mockOrgAuth(ORG_A_ID);

    vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
      if (path.includes('/projects?')) {
        return { projects: [MOCK_PROJECT] };
      }
      if (path.includes('/members')) {
        return { members: [] };
      }
      return { tasks: [] };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates status filter values and defaults invalid values to ALL', () => {
    expect(parseTaskStatusFilter('IN_PROGRESS')).toBe('IN_PROGRESS');
    expect(parseTaskStatusFilter('DONE')).toBe('DONE');
    expect(parseTaskStatusFilter('ALL')).toBe('ALL');
    expect(parseTaskStatusFilter('INVALID_STATUS')).toBe('ALL');
    expect(parseTaskStatusFilter(null)).toBe('ALL');
    expect(parseTaskStatusFilter(undefined)).toBe('ALL');
  });

  it('defaults to ALL without calling router.replace or router.push when no URL param or saved filter exists', async () => {
    renderTasksPage();

    const select = await screen.findByLabelText(/filter by status/i);
    expect(select).toHaveValue('ALL');
    expect(replaceMock).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('gives URL search param precedence over sessionStorage without redundant router calls', async () => {
    writeSavedStatusFilter(ORG_A_ID, 'DONE');
    currentSearchParams = new URLSearchParams('status=IN_PROGRESS');

    renderTasksPage();

    const select = await screen.findByLabelText(/filter by status/i);
    expect(select).toHaveValue('IN_PROGRESS');
    expect(readSavedStatusFilter(ORG_A_ID)).toBe('IN_PROGRESS');
    expect(replaceMock).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('safely resets invalid ?status= values to ALL and cleans the URL while preserving other params', async () => {
    currentSearchParams = new URLSearchParams('view=board&status=INVALID_VALUE');

    renderTasksPage();

    const select = await screen.findByLabelText(/filter by status/i);
    expect(select).toHaveValue('ALL');
    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith('/tasks?view=board', { scroll: false });
    });
  });

  it('uses router.push on explicit dropdown changes and clears both URL param and sessionStorage when ALL is selected', async () => {
    const user = userEvent.setup();
    currentSearchParams = new URLSearchParams('view=board');
    renderTasksPage();

    const select = await screen.findByLabelText(/filter by status/i);
    await user.selectOptions(select, 'IN_PROGRESS');

    expect(select).toHaveValue('IN_PROGRESS');
    expect(window.sessionStorage.getItem(getTaskStatusStorageKey(ORG_A_ID))).toBe('IN_PROGRESS');
    expect(pushMock).toHaveBeenCalledWith('/tasks?view=board&status=IN_PROGRESS', {
      scroll: false,
    });

    await user.selectOptions(select, 'ALL');

    expect(select).toHaveValue('ALL');
    expect(window.sessionStorage.getItem(getTaskStatusStorageKey(ORG_A_ID))).toBeNull();
    expect(pushMock).toHaveBeenCalledWith('/tasks?view=board', { scroll: false });
  });

  it('persists selected status filter across unmount and remount without firing an initial unfiltered tasks request when projects are cached', async () => {
    const user = userEvent.setup();
    const sharedQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    sharedQueryClient.setQueryData(['projects', ORG_A_ID], { projects: [MOCK_PROJECT] });

    const { unmount } = renderTasksPage(sharedQueryClient);

    const select = await screen.findByLabelText(/filter by status/i);
    await user.selectOptions(select, 'IN_PROGRESS');
    expect(pushMock).toHaveBeenCalledWith('/tasks?status=IN_PROGRESS', { scroll: false });

    // Simulate navigating away to /workflows and returning via sidebar link (/tasks with no query string)
    unmount();
    currentSearchParams = new URLSearchParams();
    replaceMock.mockClear();
    pushMock.mockClear();

    const getSpy = vi.spyOn(apiClient, 'get');
    getSpy.mockClear();

    renderTasksPage(sharedQueryClient);

    const restoredSelect = await screen.findByLabelText(/filter by status/i);
    await waitFor(() => {
      expect(restoredSelect).toHaveValue('IN_PROGRESS');
    });
    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(replaceMock).toHaveBeenCalledWith('/tasks?status=IN_PROGRESS', { scroll: false });
    expect(pushMock).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(getSpy).toHaveBeenCalledWith(
        `/organizations/${ORG_A_ID}/tasks?limit=25&status=IN_PROGRESS`,
      );
    });
    const taskRequests = getSpy.mock.calls
      .map(([path]) => path)
      .filter((path) => path.includes('/tasks?'));
    expect(taskRequests).not.toContain(`/organizations/${ORG_A_ID}/tasks?limit=25`);
  });

  it('stores and restores each organization filter independently when switching organizations', async () => {
    writeSavedStatusFilter(ORG_A_ID, 'IN_PROGRESS');
    writeSavedStatusFilter(ORG_B_ID, 'BLOCKED');
    currentSearchParams = new URLSearchParams('status=IN_PROGRESS');

    const { rerender, queryClient } = renderTasksPage();
    expect(await screen.findByLabelText(/filter by status/i)).toHaveValue('IN_PROGRESS');

    // Switch active organization from ORG_A to ORG_B
    mockOrgAuth(ORG_B_ID, 'Beta Org');
    rerender(
      <QueryClientProvider client={queryClient}>
        <TasksPage />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText(/filter by status/i)).toHaveValue('BLOCKED');
    });
    expect(replaceMock).toHaveBeenCalledWith('/tasks?status=BLOCKED', { scroll: false });
    expect(readSavedStatusFilter(ORG_A_ID)).toBe('IN_PROGRESS');
    expect(readSavedStatusFilter(ORG_B_ID)).toBe('BLOCKED');
  });

  it('opens an Overdue link unfiltered by the remembered status', async () => {
    writeSavedStatusFilter(ORG_A_ID, 'DONE');
    currentSearchParams = new URLSearchParams('state=overdue');
    const getSpy = vi.spyOn(apiClient, 'get');
    renderTasksPage();

    await waitFor(() => {
      expect(getSpy).toHaveBeenCalledWith(
        `/organizations/${ORG_A_ID}/tasks?limit=25&state=overdue`,
      );
    });
    expect(screen.getByLabelText(/filter by status/i)).toHaveValue('ALL');
  });

  it('opens a linked task even when it is not in the list', async () => {
    currentSearchParams = new URLSearchParams('task=t-77');
    vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
      if (path.endsWith('/tasks/t-77')) {
        return {
          task: {
            id: 't-77',
            organizationId: ORG_A_ID,
            projectId: PROJECT_ID,
            milestoneId: null,
            parentTaskId: null,
            assigneeId: null,
            title: 'Opened from a notification',
            description: null,
            status: 'TODO',
            priority: 'LOW',
            dueDate: null,
            version: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        };
      }
      return {
        projects: [MOCK_PROJECT],
        members: [],
        tasks: [],
        comments: [],
        attachments: [],
        activities: [],
        milestones: [],
      };
    });
    renderTasksPage();
    expect(await screen.findByRole('dialog', { name: 'Task details' })).toBeInTheDocument();
    expect(screen.getByText('Opened from a notification')).toBeInTheDocument();
  });
});
