'use client';

import React from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import type { AnalyticsOverviewResponse } from '@/app/(dashboard)/analytics/page';
import { EmptyState, ErrorState, LoadingState, StatusBadge } from '@/components/StateViews';
import { TaskRow } from '@/components/TaskRow';
import { buttonClass, cx, PageHeader, Panel, StatusRail } from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage, formatDateTime } from '@/lib/format';
import { useProjectOptions } from '@/lib/queries';
import type { NotificationDto, TaskDto } from '@/lib/types';
import { toQuery } from '@/lib/useUrlState';

interface TaskPage {
  tasks: TaskDto[];
  pagination: { total: number };
}

function useTaskPage(orgId: string | undefined, params: Record<string, string | number>) {
  const query = toQuery(params);
  return useQuery({
    queryKey: ['tasks', orgId, 'list', query],
    queryFn: () => apiClient.get<TaskPage>(`/organizations/${orgId}/tasks?${query}`),
    enabled: Boolean(orgId),
  });
}

function Figure({
  href,
  label,
  value,
  tone,
}: {
  href: string;
  label: string;
  value: number | undefined;
  tone?: 'bad';
}) {
  return (
    <Link href={href} className="group bg-surface px-4 py-3 -outline-offset-2 hover:bg-canvas">
      <span className="block text-ink-2 group-hover:underline">{label}</span>
      <span
        className={cx(
          'mt-0.5 block text-2xl font-semibold',
          tone === 'bad' && value ? 'text-bad' : 'text-ink',
        )}
      >
        {value ?? '–'}
      </span>
    </Link>
  );
}

const viewAll = 'text-xs font-medium text-accent hover:underline';

export default function DashboardPage() {
  const { user, activeOrganization } = useAuth();
  const orgId = activeOrganization?.id;
  const userId = user?.id ?? '';
  const { names: projectNames } = useProjectOptions(orgId);

  const open = useTaskPage(orgId, { state: 'open', limit: 1 });
  const overdue = useTaskPage(orgId, { state: 'overdue', limit: 6 });
  const blocked = useTaskPage(orgId, { status: 'BLOCKED', limit: 1 });
  const mine = useTaskPage(orgId, { state: 'open', assigneeId: userId, limit: 8 });

  // Same key as the Analytics page, so opening it next is instant
  const analytics = useQuery({
    queryKey: ['analytics-overview', orgId],
    queryFn: () =>
      apiClient.get<AnalyticsOverviewResponse>(`/organizations/${orgId}/analytics/overview`),
    enabled: Boolean(orgId),
    retry: false,
  });

  const recent = useQuery({
    queryKey: ['notifications', orgId, 'recent'],
    queryFn: () =>
      apiClient.get<{ notifications: NotificationDto[] }>(
        `/organizations/${orgId}/notifications?limit=5`,
      ),
    enabled: Boolean(orgId),
  });

  if (!activeOrganization) {
    return (
      <Panel>
        <EmptyState
          title="No active organization"
          description="Create an organization to start adding projects and tasks, or open the link in an invitation email to join one."
          action={
            <Link
              href="/organizations/new"
              data-testid="dashboard-create-org-cta"
              className={buttonClass()}
            >
              <Plus className="h-4 w-4" aria-hidden={true} />
              Create organization
            </Link>
          }
        />
      </Panel>
    );
  }

  // Projects needing attention first
  const health = [...(analytics.data?.projectHealth ?? [])]
    .filter((entry) => entry.projectStatus === 'ACTIVE' && entry.health.total_tasks > 0)
    .sort((a, b) => a.health.health_score - b.health.health_score)
    .slice(0, 6);
  const listError = open.error ?? overdue.error ?? blocked.error ?? mine.error;

  return (
    <div className="space-y-6">
      <PageHeader
        title={activeOrganization.name}
        description={new Intl.DateTimeFormat(undefined, { dateStyle: 'full' }).format(new Date())}
      />

      {listError && (
        <ErrorState
          title="Some figures could not be loaded"
          message={errorMessage(listError, 'Try again in a moment.')}
          onRetry={() => void Promise.all([open, overdue, blocked, mine].map((q) => q.refetch()))}
        />
      )}

      <Panel aria-label="Work in progress" flush>
        <div className="grid grid-cols-2 gap-px overflow-hidden rounded-t-lg border-b border-line bg-line lg:grid-cols-4">
          <Figure href="/tasks?state=open" label="Open" value={open.data?.pagination.total} />
          <Figure
            href="/tasks?state=overdue"
            label="Overdue"
            value={overdue.data?.pagination.total}
            tone="bad"
          />
          <Figure
            href="/tasks?status=BLOCKED"
            label="Blocked"
            value={blocked.data?.pagination.total}
          />
          <Figure
            href={`/tasks?state=open&assignee=${userId}`}
            label="Assigned to you"
            value={mine.data?.pagination.total}
          />
        </div>
        <div className="p-4">
          {analytics.isPending ? (
            <LoadingState label="Loading task status..." rows={1} />
          ) : analytics.data ? (
            <StatusRail
              legend
              label="All tasks by status"
              counts={analytics.data.deliverySummary.status_breakdown}
            />
          ) : (
            <p className="text-ink-2">
              The status breakdown is not available right now. Everything else on this page is up to
              date.
            </p>
          )}
        </div>
      </Panel>

      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Panel
          title="Your next tasks"
          flush
          actions={
            <Link href={`/tasks?state=open&assignee=${userId}`} className={viewAll}>
              View all
            </Link>
          }
        >
          {mine.isPending ? (
            <LoadingState label="Loading your tasks..." />
          ) : mine.data?.tasks.length ? (
            <ul className="divide-y divide-line">
              {mine.data.tasks.map((task) => (
                <TaskRow key={task.id} task={task} projectName={projectNames.get(task.projectId)} />
              ))}
            </ul>
          ) : (
            <EmptyState
              title="Nothing assigned to you"
              description="Tasks given to you appear here, soonest due date first."
            />
          )}
        </Panel>

        <Panel
          title="Overdue across the organization"
          flush
          actions={
            <Link href="/tasks?state=overdue" className={viewAll}>
              View all
            </Link>
          }
        >
          {overdue.isPending ? (
            <LoadingState label="Loading overdue tasks..." />
          ) : overdue.data?.tasks.length ? (
            <ul className="divide-y divide-line">
              {overdue.data.tasks.map((task) => (
                <TaskRow
                  showStatus={false}
                  key={task.id}
                  task={task}
                  projectName={projectNames.get(task.projectId)}
                />
              ))}
            </ul>
          ) : (
            <EmptyState title="Nothing overdue" description="Every open task is within its date." />
          )}
        </Panel>

        <Panel
          title="Projects, most at risk first"
          flush
          actions={
            <Link href="/analytics" className={viewAll}>
              Analytics
            </Link>
          }
        >
          {analytics.isPending ? (
            <LoadingState label="Loading project health..." />
          ) : analytics.error ? (
            <EmptyState
              title="Project health is not available"
              description="The analytics service did not answer. Your projects and tasks are not affected."
            />
          ) : health.length === 0 ? (
            <EmptyState
              title="No active projects with tasks"
              description="Add tasks to a project to see how it is doing."
            />
          ) : (
            <ul className="divide-y divide-line">
              {health.map(({ projectId, projectName, health: h }) => (
                <li key={projectId}>
                  <Link
                    href={`/tasks?project=${projectId}`}
                    className="block px-4 py-3 hover:bg-sunken/60"
                  >
                    <span className="flex items-center justify-between gap-3">
                      <span className="truncate font-medium">{projectName}</span>
                      <StatusBadge value={h.risk_level.toUpperCase()} />
                    </span>
                    <span className="mt-1 block text-xs text-ink-2">
                      {h.completed_tasks} of {h.total_tasks} done
                      {h.overdue_tasks > 0 && `, ${h.overdue_tasks} overdue`}
                      {h.blocked_tasks > 0 && `, ${h.blocked_tasks} blocked`}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel
          title="Latest notifications"
          flush
          actions={
            <Link href="/notifications" className={viewAll}>
              View all
            </Link>
          }
        >
          {recent.isPending ? (
            <LoadingState label="Loading notifications..." />
          ) : recent.data?.notifications.length ? (
            <ul className="divide-y divide-line">
              {recent.data.notifications.map((n) => (
                <li key={n.id} className="px-4 py-2.5">
                  <p className={n.readAt ? 'text-ink-2' : 'font-medium'}>{n.body}</p>
                  <p className="text-xs text-ink-3">{formatDateTime(n.createdAt)}</p>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              title="No notifications"
              description="You will hear about tasks assigned to you, comments and due dates."
            />
          )}
        </Panel>
      </div>
    </div>
  );
}
