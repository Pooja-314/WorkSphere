'use client';

import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ListChecks, Plus, SquareKanban } from 'lucide-react';
import { z } from 'zod';
import { ConflictBanner } from '@/components/ConflictBanner';
import {
  EmptyState,
  ErrorState,
  FormError,
  LoadingState,
  StatusBadge,
} from '@/components/StateViews';
import { LaneBoard } from '@/components/board/LaneBoard';
import { TaskDetailPanel } from '@/components/TaskDetailPanel';
import { DueDate } from '@/components/TaskRow';
import {
  Button,
  cx,
  DataTable,
  Input,
  PageHeader,
  Pagination,
  Panel,
  SearchInput,
  Select,
  STATUS_COLORS,
  Td,
  Th,
} from '@/components/ui';
import { PersonToken } from '@/components/PersonToken';
import { apiClient, isConcurrencyConflict } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage, humanize } from '@/lib/format';
import { useMembers, useProjectOptions } from '@/lib/queries';
import { canWriteTasks } from '@/lib/rbac';
import {
  parseTaskStatusFilter,
  readSavedStatusFilter,
  TASK_STATUSES,
  writeSavedStatusFilter,
  type TaskStatusFilter,
} from '@/lib/taskFilterPersistence';
import { toast } from '@/lib/toast';
import {
  TASK_PRIORITIES,
  type PaginationMeta,
  type TaskDto,
  type TaskPriority,
  type TaskStatus,
} from '@/lib/types';
import { toQuery, useUrlState } from '@/lib/useUrlState';

const PAGE_SIZE = 25;
/** The most the API returns at once. Lanes have no pages, so they say when there is more. */
const BOARD_SIZE = 100;

const createTaskSchema = z.object({
  title: z.string().trim().min(1, 'Task title is required').max(200),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']),
});

interface ConflictState {
  taskTitle: string;
  expectedVersion: number;
  message: string;
  requestId: string | null;
}

type SortField = 'title' | 'priority' | 'status' | 'dueDate';

function TasksPageContent() {
  const { user, activeOrganization, activeRole } = useAuth();
  const orgId = activeOrganization?.id;
  const queryClient = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const url = useUrlState();

  const rawUrlStatus = searchParams.get('status');
  const hasUrlStatusParam = rawUrlStatus !== null;
  const parsedUrlStatus = parseTaskStatusFilter(rawUrlStatus);
  // A link such as "Overdue" carries its own filters, so the remembered status must not narrow it
  const isDeepLink = searchParams.has('state') || searchParams.has('task');

  const [statusFilter, setStatusFilter] = useState<TaskStatusFilter>(() => parsedUrlStatus);
  const [resolvedOrgId, setResolvedOrgId] = useState<string | null>(() =>
    hasUrlStatusParam && orgId ? orgId : null,
  );
  const [newTitle, setNewTitle] = useState('');
  const [newPriority, setNewPriority] = useState<TaskPriority>('MEDIUM');
  const [newProjectId, setNewProjectId] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const prevOrgIdRef = useRef<string | undefined>(orgId);

  const filterReady = Boolean(orgId && resolvedOrgId === orgId);

  const syncStatusInUrl = useCallback(
    (nextStatus: TaskStatusFilter, mode: 'replace' | 'push') => {
      const currentQuery = searchParams.toString();
      const nextParams = new URLSearchParams(currentQuery);
      if (nextStatus === 'ALL') {
        nextParams.delete('status');
      } else {
        nextParams.set('status', nextStatus);
      }
      if (mode === 'push') {
        nextParams.delete('offset');
      }
      const nextQuery = nextParams.toString();
      if (nextQuery === currentQuery) {
        return;
      }
      const targetUrl = nextQuery ? `${pathname}?${nextQuery}` : pathname;
      if (mode === 'push') {
        router.push(targetUrl, { scroll: false });
      } else {
        router.replace(targetUrl, { scroll: false });
      }
    },
    [pathname, router, searchParams],
  );

  useEffect(() => {
    const prevOrgId = prevOrgIdRef.current;
    const orgSwitched = Boolean(prevOrgId && orgId && prevOrgId !== orgId);
    prevOrgIdRef.current = orgId;

    if (!orgId) {
      setResolvedOrgId(null);
      return;
    }

    if (orgSwitched) {
      const savedForOrg = readSavedStatusFilter(orgId);
      setStatusFilter(savedForOrg);
      setResolvedOrgId(orgId);
      syncStatusInUrl(savedForOrg, 'replace');
      return;
    }

    if (hasUrlStatusParam) {
      setStatusFilter(parsedUrlStatus);
      writeSavedStatusFilter(orgId, parsedUrlStatus);
      setResolvedOrgId(orgId);
      if (parsedUrlStatus === 'ALL') {
        syncStatusInUrl('ALL', 'replace');
      }
      return;
    }

    const saved = isDeepLink ? 'ALL' : readSavedStatusFilter(orgId);
    setStatusFilter(saved);
    setResolvedOrgId(orgId);
    if (saved !== 'ALL') {
      syncStatusInUrl(saved, 'replace');
    }
  }, [hasUrlStatusParam, isDeepLink, orgId, parsedUrlStatus, syncStatusInUrl]);

  const handleStatusFilterChange = (nextRaw: string) => {
    const nextStatus = parseTaskStatusFilter(nextRaw);
    setStatusFilter(nextStatus);
    writeSavedStatusFilter(orgId, nextStatus);
    if (orgId) {
      setResolvedOrgId(orgId);
    }
    syncStatusInUrl(nextStatus, 'push');
  };

  const canEditTasks = canWriteTasks(activeRole);
  const { projects, names: projectNames, isPending: projectsPending } = useProjectOptions(orgId);
  const { activeMembers, nameOf } = useMembers(orgId);

  const projectFilter = url.get('project');
  const sort = (url.get('sort') || 'dueDate') as SortField;
  const order = url.get('order') === 'desc' ? 'desc' : 'asc';
  const createInProject = newProjectId || projectFilter || projects[0]?.id || '';

  const asBoard = url.get('view') === 'board';

  const listQuery = toQuery({
    limit: asBoard ? BOARD_SIZE : PAGE_SIZE,
    offset: asBoard ? undefined : url.offset || undefined,
    status: statusFilter === 'ALL' ? undefined : statusFilter,
    projectId: projectFilter,
    priority: url.get('priority'),
    assigneeId: url.get('assignee'),
    state: url.get('state'),
    search: url.get('q'),
    sort: url.get('sort'),
    order: url.get('order'),
  });

  const {
    data: tasksRes,
    isPending,
    isPlaceholderData,
    error,
    refetch,
  } = useQuery({
    queryKey: ['tasks', orgId, 'list', listQuery],
    queryFn: () =>
      apiClient.get<{ tasks: TaskDto[]; pagination: PaginationMeta }>(
        `/organizations/${orgId}/tasks?${listQuery}`,
      ),
    enabled: Boolean(orgId && filterReady),
    placeholderData: keepPreviousData,
  });

  // Read by id, so a task opens from any link even when the filters hide its row
  const selectedTaskId = url.get('task');
  const selected = useQuery({
    queryKey: ['tasks', orgId, 'detail', selectedTaskId],
    queryFn: () =>
      apiClient.get<{ task: TaskDto }>(`/organizations/${orgId}/tasks/${selectedTaskId}`),
    enabled: Boolean(orgId && selectedTaskId),
  });
  const closeTask = () => url.set({ task: '', offset: url.get('offset') });
  const openTask = (id: string) => url.set({ task: id, offset: url.get('offset') });

  const refreshTasks = () => queryClient.invalidateQueries({ queryKey: ['tasks', orgId] });

  const createTaskMutation = useMutation({
    mutationFn: (payload: { title: string; priority: TaskPriority }) =>
      apiClient.post<{ task: TaskDto }>(
        `/organizations/${orgId}/projects/${createInProject}/tasks`,
        payload,
      ),
    onSuccess: async (res) => {
      setNewTitle('');
      setCreateError(null);
      toast.success(`Added “${res.task.title}”.`);
      await refreshTasks();
    },
    onError: (err) => setCreateError(errorMessage(err, 'Failed to create task')),
  });

  const updateStatusMutation = useMutation({
    mutationFn: (params: { task: TaskDto; status: TaskStatus }) =>
      apiClient.patch<{ task: TaskDto }>(`/organizations/${orgId}/tasks/${params.task.id}`, {
        version: params.task.version,
        status: params.status,
      }),
    onSuccess: async () => {
      setConflict(null);
      await refreshTasks();
    },
    onError: (err, variables) => {
      if (isConcurrencyConflict(err)) {
        setConflict({
          taskTitle: variables.task.title,
          expectedVersion: variables.task.version,
          message: err.message,
          requestId: err.requestId,
        });
      } else {
        toast.error(errorMessage(err, 'The status could not be changed.'));
      }
    },
  });

  const handleCreateTask = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const parsed = createTaskSchema.safeParse({ title: newTitle, priority: newPriority });
    if (!parsed.success) {
      setCreateError(parsed.error.issues[0]?.message ?? 'Invalid task input');
      return;
    }
    setCreateError(null);
    createTaskMutation.mutate(parsed.data);
  };

  const tasks = tasksRes?.tasks ?? [];
  const isFiltered =
    statusFilter !== 'ALL' ||
    ['project', 'priority', 'assignee', 'state', 'q'].some((key) => url.get(key));

  const clearFilters = () => {
    setStatusFilter('ALL');
    writeSavedStatusFilter(orgId, 'ALL');
    url.set({ status: '', project: '', priority: '', assignee: '', state: '', q: '' });
  };

  const sortHeader = (field: SortField, label: string, className?: string) => {
    const active = sort === field;
    return (
      <Th
        className={className}
        aria-sort={active ? (order === 'asc' ? 'ascending' : 'descending') : undefined}
      >
        <button
          type="button"
          className="-mx-1 inline-flex items-center gap-1 rounded-sm px-1 py-1 hover:text-ink"
          onClick={() =>
            url.set({ sort: field, order: active && order === 'asc' ? 'desc' : 'asc' })
          }
        >
          {label}
          {active &&
            (order === 'asc' ? (
              <ArrowUp className="h-3 w-3" aria-hidden={true} />
            ) : (
              <ArrowDown className="h-3 w-3" aria-hidden={true} />
            ))}
        </button>
      </Th>
    );
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Tasks"
        object="tasks"
        actions={
          <div role="group" aria-label="View" className="well flex gap-1 p-1 pb-1.5">
            {(
              [
                ['', 'List', ListChecks],
                ['board', 'Board', SquareKanban],
              ] as const
            ).map(([view, label, Icon]) => {
              const current = (view === 'board') === asBoard;
              return (
                <button
                  key={label}
                  type="button"
                  aria-pressed={current}
                  onClick={() => url.set({ view })}
                  className={cx(
                    'inline-flex h-8 items-center gap-2 rounded px-3 text-sm font-medium',
                    current ? 'key text-ink' : 'text-ink-2 transition-colors hover:text-ink',
                  )}
                >
                  <Icon className="h-4 w-4" strokeWidth={1.75} aria-hidden={true} />
                  {label}
                </button>
              );
            })}
          </div>
        }
      />

      {conflict && (
        <ConflictBanner
          {...conflict}
          onReload={() => {
            setConflict(null);
            void refreshTasks();
          }}
          onDismiss={() => setConflict(null)}
        />
      )}

      {canEditTasks && projects.length > 0 && (
        <form
          onSubmit={handleCreateTask}
          aria-label="Add a task"
          className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto_auto]"
        >
          <Input
            aria-label="New task title"
            value={newTitle}
            maxLength={200}
            aria-invalid={Boolean(createError)}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="Add a task"
          />
          <Select
            aria-label="New task project"
            value={createInProject}
            onChange={(e) => setNewProjectId(e.target.value)}
            className="sm:max-w-48"
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <Select
            aria-label="New task priority"
            value={newPriority}
            onChange={(e) => setNewPriority(e.target.value as TaskPriority)}
          >
            {TASK_PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {humanize(p)}
              </option>
            ))}
          </Select>
          <Button type="submit" pending={createTaskMutation.isPending}>
            <Plus className="h-4 w-4" aria-hidden={true} />
            Add task
          </Button>
        </form>
      )}
      <FormError>{createError}</FormError>

      <Panel aria-label="Task list" flush>
        <div
          role="search"
          aria-label="Filter tasks"
          className="grid grid-cols-2 gap-2 border-b border-line p-3 sm:flex sm:flex-wrap"
        >
          <SearchInput
            label="Search tasks"
            value={url.get('q')}
            onSearch={(q) => url.set({ q })}
            className="col-span-2 sm:w-56"
          />
          <Select
            aria-label="Select project"
            value={projectFilter}
            onChange={(e) => url.set({ project: e.target.value })}
            className="sm:max-w-48"
          >
            <option value="">All projects</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => handleStatusFilterChange(e.target.value)}
          >
            <option value="ALL">Any status</option>
            {TASK_STATUSES.map((s) => (
              <option key={s} value={s}>
                {humanize(s)}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Filter by due date"
            value={url.get('state')}
            onChange={(e) => url.set({ state: e.target.value })}
          >
            <option value="">Open and done</option>
            <option value="open">Open only</option>
            <option value="overdue">Overdue only</option>
          </Select>
          <Select
            aria-label="Filter by priority"
            value={url.get('priority')}
            onChange={(e) => url.set({ priority: e.target.value })}
          >
            <option value="">Any priority</option>
            {TASK_PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {humanize(p)}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Filter by assignee"
            value={url.get('assignee')}
            onChange={(e) => url.set({ assignee: e.target.value })}
            className="sm:max-w-48"
          >
            <option value="">Anyone</option>
            {activeMembers.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.userId === user?.id ? `${m.fullName} (you)` : m.fullName}
              </option>
            ))}
          </Select>
          {isFiltered && (
            <Button variant="quiet" onClick={clearFilters}>
              Clear filters
            </Button>
          )}
        </div>

        {error ? (
          <div className="p-4">
            <ErrorState
              title="Tasks could not be loaded"
              message={errorMessage(error, 'Failed to load tasks')}
              onRetry={() => void refetch()}
            />
          </div>
        ) : !filterReady || isPending || projectsPending ? (
          <LoadingState label="Loading tasks..." rows={6} />
        ) : tasks.length === 0 ? (
          isFiltered ? (
            <EmptyState
              title="No tasks match these filters"
              description="Try a different word or remove a filter."
              action={
                <Button variant="secondary" onClick={clearFilters}>
                  Clear filters
                </Button>
              }
            />
          ) : projects.length === 0 ? (
            <EmptyState
              title="Create a project first"
              description="Every task belongs to a project. Once there is one, you can add tasks here."
            />
          ) : (
            <EmptyState
              title="No tasks yet"
              description={
                canEditTasks
                  ? 'Add the first one above.'
                  : 'Tasks appear here when your team adds them.'
              }
            />
          )
        ) : asBoard ? (
          <div className={isPlaceholderData ? 'opacity-60' : undefined}>
            {tasksRes!.pagination.total > tasks.length && (
              <p role="status" className="px-4 pt-3 text-ink-2">
                Showing the first {tasks.length} of {tasksRes!.pagination.total} tasks. Use the
                filters to narrow them down.
              </p>
            )}
            <LaneBoard
              tasks={tasks}
              canMove={canEditTasks}
              projectName={(id) => projectNames.get(id)}
              personName={nameOf}
              moving={
                updateStatusMutation.isPending
                  ? {
                      id: updateStatusMutation.variables.task.id,
                      status: updateStatusMutation.variables.status,
                    }
                  : null
              }
              onOpen={openTask}
              onMove={(task, status) => updateStatusMutation.mutate({ task, status })}
            />
          </div>
        ) : (
          <div className={isPlaceholderData ? 'opacity-60' : undefined}>
            <DataTable
              label="Tasks"
              head={
                <>
                  {sortHeader('title', 'Task')}
                  {sortHeader('status', 'Status')}
                  {sortHeader('priority', 'Priority', 'max-md:hidden')}
                  <Th className="max-lg:hidden">Assignee</Th>
                  {sortHeader('dueDate', 'Due', 'max-sm:hidden')}
                </>
              }
            >
              {tasks.map((task) => (
                <tr key={task.id} className="transition-colors hover:bg-sunken">
                  <Td className="w-full max-w-0">
                    <button
                      type="button"
                      onClick={() => openTask(task.id)}
                      title={task.title}
                      className="block max-w-full truncate rounded-sm text-left font-medium hover:underline"
                    >
                      {task.title}
                    </button>
                    <span className="flex gap-2 truncate text-xs text-ink-3">
                      <span className="truncate">{projectNames.get(task.projectId)}</span>
                      <span className="sm:hidden">
                        <DueDate task={task} />
                      </span>
                    </span>
                  </Td>
                  <Td>
                    {canEditTasks ? (
                      <span className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className={cx(
                            'tile h-4 w-5 shrink-0 rounded-[4px] max-sm:hidden',
                            STATUS_COLORS[task.status],
                          )}
                        />
                        <Select
                          aria-label={`Status for ${task.title}`}
                          value={task.status}
                          disabled={updateStatusMutation.isPending}
                          onChange={(e) =>
                            updateStatusMutation.mutate({
                              task,
                              status: e.target.value as TaskStatus,
                            })
                          }
                          className="w-28"
                        >
                          {TASK_STATUSES.map((s) => (
                            <option key={s} value={s}>
                              {humanize(s)}
                            </option>
                          ))}
                        </Select>
                      </span>
                    ) : (
                      <StatusBadge value={task.status} />
                    )}
                  </Td>
                  <Td className="max-md:hidden">
                    <StatusBadge value={task.priority} />
                  </Td>
                  <Td className="max-w-44 text-ink-2 max-lg:hidden">
                    {task.assigneeId ? (
                      <span className="flex items-center gap-2">
                        <PersonToken small name={nameOf(task.assigneeId)} />
                        <span className="truncate">{nameOf(task.assigneeId)}</span>
                      </span>
                    ) : (
                      <span className="text-ink-3">Unassigned</span>
                    )}
                  </Td>
                  <Td className="max-sm:hidden">
                    <DueDate task={task} />
                  </Td>
                </tr>
              ))}
            </DataTable>
          </div>
        )}
        {tasksRes?.pagination && !asBoard && (
          <Pagination {...tasksRes.pagination} onChange={url.setOffset} noun="Task" />
        )}
      </Panel>

      {selectedTaskId && orgId && selected.data && (
        <TaskDetailPanel
          key={selectedTaskId}
          orgId={orgId}
          projectId={selected.data.task.projectId}
          projectName={projectNames.get(selected.data.task.projectId)}
          task={selected.data.task}
          canWrite={canEditTasks}
          currentUserId={user?.id ?? null}
          onClose={closeTask}
          onTaskUpdated={() => void refreshTasks()}
          onSelectTask={openTask}
        />
      )}
      {selectedTaskId && selected.error && (
        <ErrorState
          title="That task could not be opened"
          message={errorMessage(selected.error, 'It may have been deleted.')}
          onRetry={closeTask}
        />
      )}
    </div>
  );
}

export default function TasksPage() {
  return (
    <Suspense fallback={<LoadingState label="Loading tasks..." />}>
      <TasksPageContent />
    </Suspense>
  );
}
