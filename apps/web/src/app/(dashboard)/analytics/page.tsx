'use client';

import React from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Dial } from '@/components/Dial';
import { IsoStack } from '@/components/IsoStack';
import { PersonToken } from '@/components/PersonToken';
import { EmptyState, ErrorState, LoadingState, StatusBadge } from '@/components/StateViews';
import { cx, DataTable, PageHeader, Panel, StatusRail, Td, Th } from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage } from '@/lib/format';
import { projectParts } from '@/lib/projectParts';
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

type Assignee = NonNullable<WorkloadDto['assignees']>[number];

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
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-5 py-3.5">
      <dt className="self-end font-medium text-ink-2">{label}</dt>
      <dd
        style={{ fontStretch: '108%' }}
        className="row-span-2 whitespace-nowrap text-2xl font-semibold"
        data-testid={testId}
      >
        {value}
      </dd>
      <dd className="self-start text-xs text-ink-3">{note}</dd>
    </div>
  );
}

const SKYLINE_LIMIT = 12;

/** Projects side by side on one baseline. Height is the number of tasks, so sizes compare. */
function Skyline({ projects }: { projects: ProjectHealthEntryDto[] }) {
  const shown = projects
    .filter((p) => p.health.total_tasks > 0)
    .sort((a, b) => a.health.health_score - b.health.health_score)
    .slice(0, SKYLINE_LIMIT);
  if (shown.length === 0) return null;
  const tallest = Math.max(...shown.map((p) => p.health.total_tasks));
  return (
    // The table below says the same in words
    <div aria-hidden="true" className="border-b border-line px-5 pb-4 pt-5">
      <ul className="mb-1 flex flex-wrap gap-x-5 gap-y-1 text-xs text-ink-2" aria-hidden="true">
        {projectParts(shown[0]!.health).map((part) => (
          <li key={part.label} className="flex items-center gap-1.5">
            <span
              className="tile h-2.5 w-3 rounded-[2px]"
              style={{ '--enamel': `var(${part.color})` } as React.CSSProperties}
            />
            {part.label}
          </li>
        ))}
        <li className="ml-auto">Height is the number of tasks. Most at risk first.</li>
      </ul>
      <ul className="flex items-end gap-2 overflow-x-auto pb-1 sm:gap-4">
        {shown.map(({ projectId, projectName, health }, i) => (
          <li key={projectId} className="min-w-[6.5rem] max-w-44 flex-1">
            <Link
              tabIndex={-1}
              href={`/tasks?project=${projectId}`}
              className="group flex flex-col items-center rounded px-1 pb-1 pt-2 text-center transition-colors hover:bg-sunken"
            >
              <span className="grow-y" style={{ animationDelay: `${i * 70}ms` }}>
                <IsoStack
                  parts={projectParts(health)}
                  height={Math.max((health.total_tasks / tallest) * 150, 6)}
                  size={76}
                  minSlab={2}
                />
              </span>
              <span className="w-full truncate font-medium group-hover:underline">
                {projectName}
              </span>
              <span className="text-xs text-ink-2">
                {health.total_tasks} {health.total_tasks === 1 ? 'task' : 'tasks'}
                {health.overdue_tasks > 0 && (
                  <span className="font-medium text-bad">, {health.overdue_tasks} overdue</span>
                )}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

const SCORE_COLORS: Record<string, string> = {
  HEALTHY: '--done',
  AT_RISK: '--review',
  CRITICAL: '--blocked',
};

/** Above this a row of tiles stops being countable, and a bar says it better. */
const TILE_LIMIT = 30;

function Load({ person, busiest }: { person: Assignee; busiest: number }) {
  if (busiest > TILE_LIMIT) {
    return (
      <span aria-hidden="true" className="well block h-4 p-0.5 pb-1">
        <span
          className="tile grow-x block h-full rounded-sm [--enamel:var(--todo)]"
          style={{ width: `${(person.open_tasks / busiest) * 100}%` }}
        />
      </span>
    );
  }
  return (
    <span aria-hidden="true" className="well flex min-h-8 flex-wrap gap-x-1 gap-y-1.5 p-1.5 pb-2">
      {Array.from({ length: person.open_tasks }, (_, i) => (
        <span
          key={i}
          className={cx(
            'tile drop-in h-4 w-6 rounded-[3px]',
            i < person.blocked_tasks ? '[--enamel:var(--blocked)]' : '[--enamel:var(--todo)]',
          )}
          style={{ animationDelay: `${i * 30}ms` }}
        />
      ))}
    </span>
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
        <PageHeader title="Analytics" object="analytics" />
        <Panel flush>
          <LoadingState label="Loading analytics..." rows={6} />
        </Panel>
      </div>
    );
  }
  if (error || !data?.deliverySummary || !data.workload) {
    return (
      <div className="space-y-6">
        <PageHeader title="Analytics" object="analytics" />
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
        object="analytics"
        description={`Worked out from the tasks in ${activeOrganization?.name ?? 'this organization'}, just now.`}
      />
      {data.tasksTruncated && (
        <p role="status" className="rounded-lg bg-warn-soft px-4 py-3 text-warn">
          This organization has more than 10,000 tasks, so these figures cover the newest 10,000.
        </p>
      )}

      <Panel aria-label="Delivery figures" flush>
        <div
          data-testid="analytics-kpis"
          className="grid grid-cols-2 border-b border-line lg:grid-cols-[1fr_1fr_1.35fr]"
        >
          <Dial
            label="Finished"
            testId="metric-completion-rate"
            value={delivery.completion_rate}
            note={`${delivery.completed_tasks} of ${delivery.total_tasks} tasks`}
          />
          <Dial
            label="Finished on time"
            color="--progress"
            value={delivery.on_time_delivery_rate}
            note={
              delivery.on_time_delivery_rate === null
                ? 'No finished tasks with a due date yet'
                : 'of finished tasks that had a due date'
            }
          />
          <dl className="flex flex-col justify-center divide-y divide-line border-line max-lg:col-span-2 max-lg:border-t lg:col-span-1 lg:border-l lg:border-t-0">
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
              note={`${percent(delivery.overdue_rate)} of open tasks`}
            />
          </dl>
        </div>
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
          <>
            <Skyline projects={projectHealth} />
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
                    {health.total_tasks === 0 ? (
                      '–'
                    ) : (
                      <span className="flex items-center justify-end gap-3">
                        <span
                          aria-hidden="true"
                          className="well block h-3 w-24 p-0.5 max-sm:hidden"
                        >
                          <span
                            className="grow-x block h-full rounded-[2px]"
                            style={{
                              width: `${health.health_score}%`,
                              background: `rgb(var(${SCORE_COLORS[health.risk_level.toUpperCase()] ?? '--todo'}))`,
                            }}
                          />
                        </span>
                        <span className="w-14">{Math.round(health.health_score)}/100</span>
                      </span>
                    )}
                  </Td>
                  <Td className="whitespace-nowrap text-right max-sm:hidden">
                    {health.completed_tasks} of {health.total_tasks}
                  </Td>
                  <Td className="text-right max-md:hidden">{health.blocked_tasks}</Td>
                  <Td className="text-right max-md:hidden">{health.overdue_tasks}</Td>
                </tr>
              ))}
            </DataTable>
          </>
        )}
        <p className="border-t border-line px-4 py-2 text-xs text-ink-3">
          The score starts at 100 and drops for overdue, blocked, urgent and unfinished tasks.
          {data.projectsTruncated && ' Only the 50 most recently changed projects are shown.'}
        </p>
      </Panel>

      <Panel
        title="Open tasks by person"
        description="One tile is one open task. Red tiles are blocked."
        flush
      >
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
                className="grid items-center gap-x-5 gap-y-2 px-5 py-3 sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)_auto]"
              >
                <Link
                  href={`/tasks?state=open&assignee=${person.assignee_id}`}
                  className="group flex items-center gap-3"
                >
                  <PersonToken name={nameOf(person.assignee_id)} />
                  <span className="min-w-0">
                    <span className="block truncate font-medium group-hover:underline">
                      {nameOf(person.assignee_id)}
                    </span>
                    <span className="block text-xs text-ink-2">
                      {[
                        person.high_priority_tasks > 0 &&
                          `${person.high_priority_tasks} high priority`,
                        person.blocked_tasks > 0 && `${person.blocked_tasks} blocked`,
                      ]
                        .filter(Boolean)
                        .join(', ') || 'Nothing pressing'}
                    </span>
                  </span>
                </Link>
                <Load person={person} busiest={busiest} />
                <span className="text-right">
                  <span className="text-lg font-semibold">{person.open_tasks}</span>
                  {person.overloaded && (
                    <span className="block text-xs font-medium text-warn">More than most</span>
                  )}
                </span>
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
