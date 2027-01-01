import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AnalyticsPage from '@/app/(dashboard)/analytics/page';
import { apiClient, ApiError } from '@/lib/apiClient';

vi.mock('@/lib/authContext', () => ({
  useAuth: () => ({
    activeOrganization: {
      id: '20000000-0000-4000-8000-000000000001',
      name: 'Acme Alpha',
      slug: 'acme-alpha',
      role: 'OWNER',
    },
  }),
}));

function renderAnalytics() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AnalyticsPage />
    </QueryClientProvider>,
  );
}

/** Members only supply names, so the analytics answer is the one under test. */
function mockGet(analytics: () => Promise<unknown>) {
  return vi
    .spyOn(apiClient, 'get')
    .mockImplementation((path) =>
      path.includes('/members') ? Promise.resolve({ members: [] }) : analytics(),
    );
}

describe('AnalyticsPage (A01 FastAPI Analytics Integration)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders FastAPI analytics telemetry from /organizations/:orgId/analytics/overview', async () => {
    const getSpy = mockGet(async () => ({
      source: 'fastapi-analytics',
      organizationId: '20000000-0000-4000-8000-000000000001',
      deliverySummary: {
        organization_id: '20000000-0000-4000-8000-000000000001',
        window_days: 14,
        total_tasks: 10,
        completed_tasks: 7,
        completed_in_window: 5,
        velocity_per_day: 0.36,
        completion_rate: 0.7,
        overdue_count: 1,
        overdue_rate: 0.1,
        on_time_delivery_rate: 0.86,
        avg_cycle_time_hours: 12.5,
        status_breakdown: { DONE: 7, IN_PROGRESS: 3 },
      },
      workload: {
        organization_id: '20000000-0000-4000-8000-000000000001',
        total_open_tasks: 3,
        unassigned_open_tasks: 1,
        overloaded_assignee_count: 0,
        average_open_tasks_per_assignee: 1.5,
        max_open_tasks: 2,
        workload_imbalance_ratio: 1.33,
      },
      projectHealth: [
        {
          projectId: '40000000-0000-4000-8000-000000000001',
          projectName: 'Alpha Q1 Launch',
          projectStatus: 'ACTIVE',
          updatedAt: '2026-12-06T00:00:00.000Z',
          health: {
            organization_id: '20000000-0000-4000-8000-000000000001',
            project_id: '40000000-0000-4000-8000-000000000001',
            health_score: 88,
            risk_level: 'LOW',
            total_tasks: 10,
            completed_tasks: 7,
            open_tasks: 3,
            blocked_tasks: 0,
            overdue_tasks: 1,
            completion_rate: 0.7,
            overdue_rate: 0.1,
            blocked_rate: 0,
            risk_factors: [],
          },
        },
      ],
    }));

    renderAnalytics();

    await waitFor(() => {
      expect(screen.getByTestId('metric-completion-rate')).toHaveTextContent('70%');
    });
    expect(getSpy).toHaveBeenCalledWith(
      '/organizations/20000000-0000-4000-8000-000000000001/analytics/overview',
    );
    expect(screen.getByTestId('metric-velocity')).toHaveTextContent('0.36/day');
    expect(screen.getByTestId('metric-open-tasks')).toHaveTextContent('3');
    expect(screen.getByTestId('metric-overdue-tasks')).toHaveTextContent('1');
    expect(screen.getByTestId('analytics-source-badge')).toHaveTextContent(
      'Source: fastapi-analytics',
    );
    expect(
      within(screen.getByRole('table', { name: 'Project health' })).getByRole('link', {
        name: 'Alpha Q1 Launch',
      }),
    ).toBeInTheDocument();
    expect(screen.getByText('88/100')).toBeInTheDocument();
  });

  it('renders an explicit error state when the FastAPI analytics service is unavailable', async () => {
    mockGet(() =>
      Promise.reject(
        new ApiError({
          status: 502,
          code: 'ANALYTICS_SERVICE_UNAVAILABLE',
          message: 'Analytics service is currently unavailable',
        }),
      ),
    );

    renderAnalytics();

    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });
    expect(screen.getByText(/Analytics service unavailable/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });

  it('renders an empty state when no project telemetry exists', async () => {
    mockGet(async () => ({
      source: 'fastapi-analytics',
      organizationId: '20000000-0000-4000-8000-000000000001',
      deliverySummary: {
        organization_id: '20000000-0000-4000-8000-000000000001',
        window_days: 14,
        total_tasks: 0,
        completed_tasks: 0,
        completed_in_window: 0,
        velocity_per_day: 0,
        completion_rate: 0,
        overdue_count: 0,
        overdue_rate: 0,
        on_time_delivery_rate: 1,
        avg_cycle_time_hours: null,
        status_breakdown: {},
      },
      workload: {
        organization_id: '20000000-0000-4000-8000-000000000001',
        total_open_tasks: 0,
        unassigned_open_tasks: 0,
        overloaded_assignee_count: 0,
        average_open_tasks_per_assignee: 0,
        max_open_tasks: 0,
        workload_imbalance_ratio: 0,
      },
      projectHealth: [],
    }));

    renderAnalytics();

    await waitFor(() => {
      expect(screen.getByText(/No project figures yet/i)).toBeInTheDocument();
    });
  });
});
