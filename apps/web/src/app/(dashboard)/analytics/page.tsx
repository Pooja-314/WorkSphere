'use client';

import React from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { EmptyState, ErrorState, LoadingState, StatusBadge } from '@/components/StateViews';
import { DataTable, PageHeader, Panel, StatusRail, Td, Th } from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage } from '@/lib/format';
import { useMembers } from '@/lib/queries';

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
  /** Null until a task with a due date has been finished. */
  on_time_delivery_rate: number | null;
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
  assignees?: Array<{
    assignee_id: string;
    open_tasks: number;
    high_priority_tasks: number;
    blocked_tasks: number;
    overloaded: boolean;
  }>;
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
  tasksTruncated?: boolean;
  projectsTruncated?: boolean;
  deliverySummary: DeliverySummaryDto;
  workload: WorkloadDto;
  projectHealth: ProjectHealthEntryDto[];
}

function Stat({
  label,
  value,
  note,
  testId,
}: {
  label: string;
  value: React.ReactNode;
  note: string;
  testId: string;
}) {
  return (
    <div className="bg-surface p-4">
      <dt className="text-ink-2">{label}</dt>
      <dd className="mt-0.5 text-2xl font-semibold" data-testid={testId}>
        {value}
      </dd>
      <dd className="mt-0.5 text-xs text-ink-3">{note}</dd>
    </div>
  );
}

const percent = (rate: number): string => `${Math.round(rate * 100)}%`;

function cycleTime(hours: number | null): string {
  if (hours === null) return 'no finished tasks yet';
  if (hours < 1) return 'under an hour on average';
  return hours < 48
    ? `${Math.round(hours)} hours on average`
    : `${Math.round(hours / 24)} days on average`;
}

export default function AnalyticsPage() {
  const { activeOrganization } = useAuth();
  const orgId = activeOrganization?.id;
  const { nameOf } = useMembers(orgId);

  const { data, isPending, error, refetch } = useQuery({
    queryKey: ['analytics-overview', orgId],
    queryFn: () =>
      apiClient.get<AnalyticsOverviewResponse>(`/organizations/${orgId}/analytics/overview`),
    enabled: Boolean(orgId),
    retry: false,
  });

  if (isPending && orgId) {
    return (
      <div className="space-y-6">
        <PageHeader title="Analytics" />
        <Panel flush>
          <LoadingState label="Loading analytics..." rows={6} />
        </Panel>
      </div>
    );
  }
  if (error || !data?.deliverySummary || !data.workload) {
    return (
      <div className="space-y-6">
        <PageHeader title="Analytics" />
        <ErrorState
          title="Analytics service unavailable"
          message={errorMessage(error, 'Unable to load analytics from the analytics service.')}
          onRetry={() => void refetch()}
        />
      </div>
    );
  }

  const { deliverySummary: delivery, workload, projectHealth } = data;
  const people = workload.assignees ?? [];
  const busiest = Math.max(1, ...people.map((p) => p.open_tasks));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Analytics"
        description={`Worked out from the tasks in ${activeOrganization?.name ?? 'this organization'}, just now.`}
      />
      {data.tasksTruncated && (
        <p role="status" className="rounded-lg bg-warn-soft px-4 py-3 text-warn">
          This organization has more than 10,000 tasks, so these figures cover the newest 10,000.
        </p>
      )}

      <Panel aria-label="Delivery figures" flush>
        <dl
          data-testid="analytics-kpis"
          className="grid grid-cols-2 gap-px overflow-hidden rounded-t-lg border-b border-line bg-line lg:grid-cols-4"
        >
          <Stat
            label="Finished"
            testId="metric-completion-rate"
            value={percent(delivery.completion_rate)}
            note={`${delivery.completed_tasks} of ${delivery.total_tasks} tasks`}
          />
          <Stat
            label={`Pace, last ${delivery.window_days} days`}
            testId="metric-velocity"
            value={`${delivery.velocity_per_day.toFixed(2)}/day`}
            note={`${delivery.completed_in_window} finished, ${cycleTime(delivery.avg_cycle_time_hours)}`}
          />
          <Stat
            label="Open"
            testId="metric-open-tasks"
            value={workload.total_open_tasks}
            note={`${workload.unassigned_open_tasks} with nobody assigned`}
          />
          <Stat
            label="Overdue"
            testId="metric-overdue-tasks"
            value={delivery.overdue_count}
            note={
              delivery.on_time_delivery_rate === null
                ? 'No finished tasks with a due date yet'
                : `${percent(delivery.on_time_delivery_rate)} of dated tasks finished on time`
            }
          />
        </dl>
        <div className="p-4">
          <StatusRail legend label="All tasks by status" counts={delivery.status_breakdown} />
        </div>
      </Panel>

      <Panel title="Project health" aria-label="Project health breakdown" flush>
        {projectHealth.length === 0 ? (
          <EmptyState
            title="No project figures yet"
            description="Create a project and add tasks to see how it is doing."
          />
        ) : (
          <DataTable
            label="Project health"
            head={
              <>
                <Th>Project</Th>
                <Th>Risk</Th>
                <Th className="text-right">Score</Th>
                <Th className="text-right max-sm:hidden">Done</Th>
                <Th className="text-right max-md:hidden">Blocked</Th>
                <Th className="text-right max-md:hidden">Overdue</Th>
              </>
            }
          >
            {projectHealth.map(({ projectId, projectName, projectStatus, health }) => (
              <tr key={projectId} data-testid={`project-health-${projectId}`}>
                <Td className="w-full max-w-0">
                  <Link
                    href={`/tasks?project=${projectId}`}
                    className="block truncate font-medium hover:underline"
                  >
                    {projectName}
                  </Link>
                  <span className="block truncate text-xs text-ink-3">
                    {health.risk_factors[0] ??
                      (health.total_tasks === 0 ? 'No tasks yet' : 'Nothing standing out')}
                  </span>
                </Td>
                <Td>
                  <StatusBadge
                    value={
                      projectStatus === 'ACTIVE' ? health.risk_level.toUpperCase() : projectStatus
                    }
                  />
                </Td>
                <Td className="text-right">
                  {health.total_tasks === 0 ? '–' : `${Math.round(health.health_score)}/100`}
                </Td>
                <Td className="whitespace-nowrap text-right max-sm:hidden">
                  {health.completed_tasks} of {health.total_tasks}
                </Td>
                <Td className="text-right max-md:hidden">{health.blocked_tasks}</Td>
                <Td className="text-right max-md:hidden">{health.overdue_tasks}</Td>
              </tr>
            ))}
          </DataTable>
        )}
        <p className="border-t border-line px-4 py-2 text-xs text-ink-3">
          The score starts at 100 and drops for overdue, blocked, urgent and unfinished tasks.
          {data.projectsTruncated && ' Only the 50 most recently changed projects are shown.'}
        </p>
      </Panel>

      <Panel title="Open tasks by person" flush>
        {people.length === 0 ? (
          <EmptyState
            title="No open tasks are assigned"
            description="Assign tasks to see who has how much on."
          />
        ) : (
          <ul className="divide-y divide-line">
            {people.map((person) => (
              <li
                key={person.assignee_id}
                className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)_2rem] items-center gap-4 px-4 py-2.5"
              >
                <Link
                  href={`/tasks?state=open&assignee=${person.assignee_id}`}
                  className="truncate font-medium hover:underline"
                >
                  {nameOf(person.assignee_id)}
                </Link>
                <span aria-hidden="true" className="h-2 rounded-sm bg-sunken">
                  <span
                    className="block h-2 rounded-sm bg-accent"
                    style={{ width: `${(person.open_tasks / busiest) * 100}%` }}
                  />
                </span>
                <span className="text-right font-semibold">{person.open_tasks}</span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <p className="text-xs text-ink-3" data-testid="analytics-source-badge">
        Source: {data.source}
      </p>
    </div>
  );
}
