'use client';

import React from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Bell, Plus } from 'lucide-react';
import type { AnalyticsOverviewResponse } from '@/app/(dashboard)/analytics/page';
import { LANE_ORDER, TaskBoard } from '@/components/board/TaskBoard';
import { IsoStack } from '@/components/IsoStack';
import { EmptyState, ErrorState, LoadingState, StatusBadge } from '@/components/StateViews';
import { TaskRow } from '@/components/TaskRow';
import { buttonClass, cx, PageHeader, Panel } from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { NOTICE_ICONS } from '@/lib/noticeIcons';
import { projectParts } from '@/lib/projectParts';
import { describeDue, errorMessage, formatDateTime } from '@/lib/format';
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
  note,
  tone,
}: {
  href: string;
  label: string;
  value: number | undefined;
  note?: string;
  tone?: 'bad';
}) {
  return (
    <Link
      href={href}
      className="group relative block px-5 py-4 -outline-offset-2 transition-colors duration-150 hover:bg-sunken active:shadow-well"
    >
      <span className="font-medium text-ink-2 group-hover:underline">{label}</span>
      <span
        style={{ fontStretch: '112%' }}
        className={cx(
          'mt-0.5 block text-2xl font-semibold sm:text-3xl',
          tone === 'bad' && value ? 'text-bad' : 'text-ink',
        )}
      >
        {value ?? '–'}
      </span>
      <span className="mt-1 block truncate text-xs text-ink-3">{note ?? '\u00a0'}</span>
    </Link>
  );
}

const viewAll = 'text-xs font-medium text-accent hover:underline';

export default function DashboardPage() {
  const { user, activeOrganization } = useAuth();
  const orgId = activeOrganization?.id;
  const userId = user?.id ?? '';
  const { names: projectNames } = useProjectOptions(orgId);

  const open = useTaskPage(orgId, { state: 'open', limit: 100 });
  const done = useTaskPage(orgId, { status: 'DONE', limit: 24, sort: 'updatedAt', order: 'desc' });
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
  const listError = open.error ?? done.error ?? overdue.error ?? blocked.error ?? mine.error;

  // Exact while every open task is loaded. Beyond that the analytics service has the split.
  const openTasks = open.data?.tasks ?? [];
  const allLoaded = open.data && open.data.pagination.total <= openTasks.length;
  const breakdown = analytics.data?.deliverySummary?.status_breakdown;
  const counts = Object.fromEntries(
    LANE_ORDER.map((status) => {
      if (status === 'DONE') return [status, done.data?.pagination.total];
      if (allLoaded) return [status, openTasks.filter((t) => t.status === status).length];
      return [status, breakdown?.[status] ?? (breakdown ? 0 : undefined)];
    }),
  );
  const noteFor = (page: typeof mine, none: string) => {
    if (!page.data) return undefined;
    const next = page.data.tasks.find((t) => t.dueDate);
    return next ? `First: ${describeDue(next.dueDate!, false).text.toLowerCase()}` : none;
  };
  const totalTasks =
    open.data && done.data && open.data.pagination.total + done.data.pagination.total;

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
          onRetry={() =>
            void Promise.all([open, done, overdue, blocked, mine].map((q) => q.refetch()))
          }
        />
      )}

      <section aria-label="Work in progress" className="space-y-5">
        {open.isPending || done.isPending ? (
          <div className="md:h-[clamp(13rem,22.5vw,21rem)]">
            <LoadingState label="Loading the board..." rows={5} />
          </div>
        ) : open.data && done.data ? (
          <TaskBoard
            tasks={[...openTasks, ...done.data.tasks]}
            counts={counts}
            projectName={(id) => projectNames.get(id)}
          />
        ) : null}
        <div className="plate grid grid-cols-2 overflow-hidden lg:grid-cols-4 [&>*]:shadow-[inset_-1px_0_0_rgb(var(--shade)/0.12),inset_0_-1px_0_rgb(var(--shade)/0.12)]">
          <Figure
            href="/tasks?state=open"
            label="Open"
            value={open.data?.pagination.total}
            note={totalTasks === undefined ? undefined : `of ${totalTasks} in total`}
          />
          <Figure
            href="/tasks?state=overdue"
            label="Overdue"
            value={overdue.data?.pagination.total}
            note={noteFor(overdue, 'Everything is within its date')}
            tone="bad"
          />
          <Figure
            href="/tasks?status=BLOCKED"
            label="Blocked"
            value={blocked.data?.pagination.total}
            note={blocked.data && (blocked.data.tasks[0]?.title ?? 'Nothing is stuck')}
          />
          <Figure
            href={`/tasks?state=open&assignee=${userId}`}
            label="Assigned to you"
            value={mine.data?.pagination.total}
            note={noteFor(mine, 'No dates to watch')}
          />
        </div>
      </section>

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
                    className="group flex items-center gap-4 px-4 py-2 transition-colors hover:bg-sunken"
                  >
                    <IsoStack parts={projectParts(h)} height={26} size={34} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-3">
                        <span className="truncate font-medium">{projectName}</span>
                        <StatusBadge value={h.risk_level.toUpperCase()} />
                      </span>
                      <span className="mt-0.5 block text-xs text-ink-2">
                        {h.completed_tasks} of {h.total_tasks} done
                        {h.overdue_tasks > 0 && `, ${h.overdue_tasks} overdue`}
                        {h.blocked_tasks > 0 && `, ${h.blocked_tasks} blocked`}
                      </span>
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
              {recent.data.notifications.map((n) => {
                const Icon = NOTICE_ICONS[n.type] ?? Bell;
                return (
                  <li key={n.id} className="flex gap-3 px-4 py-2.5">
                    <Icon
                      className={cx(
                        'mt-0.5 h-4 w-4 shrink-0',
                        n.readAt ? 'text-ink-3' : 'text-accent',
                      )}
                      strokeWidth={1.75}
                      aria-hidden={true}
                    />
                    <div className="min-w-0">
                      <p className={n.readAt ? 'text-ink-2' : 'font-medium'}>{n.body}</p>
                      <p className="text-xs text-ink-3">{formatDateTime(n.createdAt)}</p>
                    </div>
                  </li>
                );
              })}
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
