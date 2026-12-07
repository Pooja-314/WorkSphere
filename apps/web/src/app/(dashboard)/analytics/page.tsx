'use client';

import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { EmptyState, ErrorState, LoadingState, StatusBadge } from '@/components/StateViews';
import { apiClient, ApiError } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';

export interface DeliverySummaryDto {
  organization_id: string;
  window_days: number;
  total_tasks: number;
  completed_tasks: number;
  completed_in_window: number;
  velocity_per_day: number;
  completion_rate: number;
  overdue_count: number;
  overdue_rate: number;
  on_time_delivery_rate: number;
  avg_cycle_time_hours: number | null;
  status_breakdown: Record<string, number>;
}

export interface WorkloadDto {
  organization_id: string;
  total_open_tasks: number;
  unassigned_open_tasks: number;
  overloaded_assignee_count: number;
  average_open_tasks_per_assignee: number;
  max_open_tasks: number;
  workload_imbalance_ratio: number;
}

export interface ProjectHealthEntryDto {
  projectId: string;
  projectName: string;
  projectStatus: string;
  updatedAt: string;
  health: {
    organization_id: string;
    project_id: string;
    health_score: number;
    risk_level: string;
    total_tasks: number;
    completed_tasks: number;
    open_tasks: number;
    blocked_tasks: number;
    overdue_tasks: number;
    completion_rate: number;
    overdue_rate: number;
    blocked_rate: number;
    risk_factors: string[];
  };
}

export interface AnalyticsOverviewResponse {
  source: 'fastapi-analytics';
  organizationId: string;
  deliverySummary: DeliverySummaryDto;
  workload: WorkloadDto;
  projectHealth: ProjectHealthEntryDto[];
}

export default function AnalyticsPage() {
  const { activeOrganization } = useAuth();
  const orgId = activeOrganization?.id;

  const {
    data: analytics,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ['analytics-overview', orgId],
    queryFn: () =>
      apiClient.get<AnalyticsOverviewResponse>(`/organizations/${orgId}/analytics/overview`),
    enabled: Boolean(orgId),
    retry: false,
  });

  const errorMessage =
    error instanceof ApiError
      ? error.message
      : error instanceof Error
        ? error.message
        : 'Unable to load analytics from the analytics service.';

  const delivery = analytics?.deliverySummary;
  const workload = analytics?.workload;
  const projectHealth = analytics?.projectHealth ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">
          Analytics &amp; Delivery Velocity
        </h1>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Project health, workload distribution, and cycle-time telemetry from FastAPI analytics for{' '}
          {activeOrganization?.name}.
        </p>
      </div>

      {isLoading ? (
        <LoadingState label="Fetching telemetry from analytics service..." />
      ) : isError || !analytics || !delivery || !workload ? (
        <ErrorState
          title="Analytics service unavailable"
          message={errorMessage}
          onRetry={() => void refetch()}
        />
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" data-testid="analytics-kpis">
            <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
                Task Completion Rate
              </p>
              <p
                className="mt-2 text-3xl font-bold text-slate-900 dark:text-slate-100"
                data-testid="metric-completion-rate"
              >
                {Math.round(delivery.completion_rate * 100)}%
              </p>
              <p className="mt-1 text-xs text-slate-500">
                {delivery.completed_tasks} of {delivery.total_tasks} tasks completed
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
                Delivery Velocity ({delivery.window_days}d)
              </p>
              <p
                className="mt-2 text-3xl font-bold text-emerald-600 dark:text-emerald-400"
                data-testid="metric-velocity"
              >
                {delivery.velocity_per_day.toFixed(2)}/day
              </p>
              <p className="mt-1 text-xs text-slate-500">
                {delivery.completed_in_window} completed in window
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
                Open Workload
              </p>
              <p
                className="mt-2 text-3xl font-bold text-blue-600 dark:text-blue-400"
                data-testid="metric-open-tasks"
              >
                {workload.total_open_tasks}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                {workload.unassigned_open_tasks} unassigned · {workload.overloaded_assignee_count}{' '}
                overloaded
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
                Overdue Tasks
              </p>
              <p
                className="mt-2 text-3xl font-bold text-amber-600 dark:text-amber-400"
                data-testid="metric-overdue-tasks"
              >
                {delivery.overdue_count}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                On-time delivery: {Math.round(delivery.on_time_delivery_rate * 100)}%
              </p>
            </div>
          </div>

          <section
            aria-label="Project health breakdown"
            className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Project Health Breakdown
              </h2>
              <span
                className="text-xs font-mono text-slate-500"
                data-testid="analytics-source-badge"
              >
                Source: {analytics.source}
              </span>
            </div>
            {projectHealth.length === 0 ? (
              <div className="mt-4">
                <EmptyState
                  title="No project telemetry yet"
                  description="Create projects and tasks to populate FastAPI project health and velocity metrics."
                />
              </div>
            ) : (
              <div className="mt-4 space-y-3">
                {projectHealth.map((entry) => (
                  <div
                    key={entry.projectId}
                    data-testid={`project-health-${entry.projectId}`}
                    className="flex flex-col justify-between gap-3 rounded-lg border border-slate-200 px-4 py-3 dark:border-slate-800 sm:flex-row sm:items-center"
                  >
                    <div>
                      <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                        {entry.projectName}
                      </p>
                      <p className="text-xs text-slate-500">
                        Health score: {entry.health.health_score}/100 ·{' '}
                        {entry.health.completed_tasks}/{entry.health.total_tasks} tasks done ·{' '}
                        {entry.health.overdue_tasks} overdue
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <StatusBadge value={entry.health.risk_level} />
                      <StatusBadge value={entry.projectStatus} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
