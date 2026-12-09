'use client';

import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { z } from 'zod';
import { ConflictBanner } from '@/components/ConflictBanner';
import { EmptyState, ErrorState, LoadingState, StatusBadge } from '@/components/StateViews';
import { TaskDetailPanel } from '@/components/TaskDetailPanel';
import { apiClient, ApiError, isConcurrencyConflict } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { canWriteTasks } from '@/lib/rbac';
import {
  parseTaskStatusFilter,
  readSavedStatusFilter,
  TASK_STATUSES,
  writeSavedStatusFilter,
  type TaskStatusFilter,
} from '@/lib/taskFilterPersistence';
import type { ProjectDto, TaskDto, TaskPriority, TaskStatus } from '@/lib/types';

const TASK_PRIORITIES: TaskPriority[] = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'];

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

function TasksPageContent() {
  const { user, activeOrganization, activeRole } = useAuth();
  const orgId = activeOrganization?.id;
  const queryClient = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const rawUrlStatus = searchParams.get('status');
  const hasUrlStatusParam = rawUrlStatus !== null;
  const parsedUrlStatus = parseTaskStatusFilter(rawUrlStatus);

  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<TaskStatusFilter>(() => parsedUrlStatus);
  const [resolvedOrgId, setResolvedOrgId] = useState<string | null>(() =>
    hasUrlStatusParam && orgId ? orgId : null,
  );
  const [newTitle, setNewTitle] = useState('');
  const [newPriority, setNewPriority] = useState<TaskPriority>('MEDIUM');
  const [createError, setCreateError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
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
      setSelectedProjectId('');
      setSelectedTaskId(null);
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

    const saved = readSavedStatusFilter(orgId);
    setStatusFilter(saved);
    setResolvedOrgId(orgId);
    if (saved !== 'ALL') {
      syncStatusInUrl(saved, 'replace');
    }
  }, [hasUrlStatusParam, orgId, parsedUrlStatus, syncStatusInUrl]);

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

  const { data: projectsRes } = useQuery({
    queryKey: ['projects', orgId],
    queryFn: () =>
      apiClient.get<{ projects: ProjectDto[] }>(`/organizations/${orgId}/projects?limit=50`),
    enabled: Boolean(orgId),
  });

  const projects = projectsRes?.projects ?? [];
  const activeProjectId = selectedProjectId || projects[0]?.id || '';

  const queryParams = new URLSearchParams({ limit: '50' });
  if (statusFilter !== 'ALL') {
    queryParams.set('status', statusFilter);
  }

  const {
    data: tasksRes,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['tasks', orgId, activeProjectId, statusFilter],
    queryFn: () =>
      apiClient.get<{ tasks: TaskDto[] }>(
        `/organizations/${orgId}/projects/${activeProjectId}/tasks?${queryParams.toString()}`,
      ),
    enabled: Boolean(orgId && activeProjectId && filterReady),
  });

  const createTaskMutation = useMutation({
    mutationFn: (payload: { title: string; priority: TaskPriority }) =>
      apiClient.post<{ task: TaskDto }>(
        `/organizations/${orgId}/projects/${activeProjectId}/tasks`,
        payload,
      ),
    onSuccess: async () => {
      setNewTitle('');
      setCreateError(null);
      await queryClient.invalidateQueries({ queryKey: ['tasks', orgId, activeProjectId] });
    },
    onError: (err) => {
      setCreateError(err instanceof ApiError ? err.message : 'Failed to create task');
    },
  });

  const updateStatusMutation = useMutation({
    mutationFn: (params: { task: TaskDto; status: TaskStatus }) =>
      apiClient.patch<{ task: TaskDto }>(`/organizations/${orgId}/tasks/${params.task.id}`, {
        version: params.task.version,
        status: params.status,
      }),
    onSuccess: async () => {
      setConflict(null);
      await queryClient.invalidateQueries({ queryKey: ['tasks', orgId, activeProjectId] });
    },
    onError: (err, variables) => {
      if (isConcurrencyConflict(err)) {
        setConflict({
          taskTitle: variables.task.title,
          expectedVersion: variables.task.version,
          message: err.message,
          requestId: err.requestId,
        });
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
  const selectedTask = tasks.find((t) => t.id === selectedTaskId) ?? null;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">Tasks</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Optimistic concurrency-protected task board with inline status updates.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <select
            aria-label="Select project"
            value={activeProjectId}
            onChange={(e) => setSelectedProjectId(e.target.value)}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          >
            {projects.length === 0 ? (
              <option value="">No projects</option>
            ) : (
              projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))
            )}
          </select>

          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => handleStatusFilterChange(e.target.value)}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          >
            <option value="ALL">All statuses</option>
            {TASK_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s.replace(/_/g, ' ')}
              </option>
            ))}
          </select>
        </div>
      </div>

      {conflict && (
        <ConflictBanner
          taskTitle={conflict.taskTitle}
          expectedVersion={conflict.expectedVersion}
          message={conflict.message}
          requestId={conflict.requestId}
          onReload={() => {
            setConflict(null);
            void refetch();
          }}
          onDismiss={() => setConflict(null)}
        />
      )}

      {canEditTasks && activeProjectId && (
        <form
          onSubmit={handleCreateTask}
          className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900 sm:flex-row sm:items-center"
        >
          <input
            type="text"
            aria-label="New task title"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="Add a new task title..."
            className="flex-1 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          />
          <select
            aria-label="New task priority"
            value={newPriority}
            onChange={(e) => setNewPriority(e.target.value as TaskPriority)}
            className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          >
            {TASK_PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
          <button
            type="submit"
            disabled={createTaskMutation.isPending}
            className="inline-flex items-center justify-center gap-1.5 rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
          >
            <Plus className="h-4 w-4" aria-hidden={true} />
            Add Task
          </button>
        </form>
      )}
      {createError && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {createError}
        </p>
      )}

      {!activeProjectId ? (
        <EmptyState
          title="Select or create a project"
          description="Tasks belong to projects. Create a project first to view and manage tasks."
        />
      ) : !filterReady || isLoading ? (
        <LoadingState label="Loading tasks..." />
      ) : error ? (
        <ErrorState
          message={error instanceof Error ? error.message : 'Failed to load tasks'}
          onRetry={() => void refetch()}
        />
      ) : tasks.length === 0 ? (
        <EmptyState
          title="No tasks match this filter"
          description="Create a new task above or clear the status filter."
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <table className="min-w-full divide-y divide-slate-200 text-sm dark:divide-slate-800">
            <thead className="bg-slate-50 dark:bg-slate-800/60">
              <tr>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-semibold text-slate-600 dark:text-slate-300"
                >
                  Task
                </th>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-semibold text-slate-600 dark:text-slate-300"
                >
                  Priority
                </th>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-semibold text-slate-600 dark:text-slate-300"
                >
                  Version
                </th>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-semibold text-slate-600 dark:text-slate-300"
                >
                  Status
                </th>
                <th
                  scope="col"
                  className="px-4 py-3 text-right font-semibold text-slate-600 dark:text-slate-300"
                >
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {tasks.map((task) => (
                <tr key={task.id}>
                  <td className="px-4 py-3 font-medium text-slate-900 dark:text-slate-100">
                    {task.title}
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge value={task.priority} />
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-slate-500 dark:text-slate-400">
                    v{task.version}
                  </td>
                  <td className="px-4 py-3">
                    {canEditTasks ? (
                      <select
                        aria-label={`Status for ${task.title}`}
                        value={task.status}
                        disabled={updateStatusMutation.isPending}
                        onChange={(e) =>
                          updateStatusMutation.mutate({
                            task,
                            status: e.target.value as TaskStatus,
                          })
                        }
                        className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        {TASK_STATUSES.map((s) => (
                          <option key={s} value={s}>
                            {s.replace(/_/g, ' ')}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <StatusBadge value={task.status} />
                    )}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button
                      type="button"
                      onClick={() => setSelectedTaskId(task.id)}
                      className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      Details
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {selectedTask && orgId && activeProjectId && (
        <TaskDetailPanel
          orgId={orgId}
          projectId={activeProjectId}
          task={selectedTask}
          allTasks={tasks}
          canWrite={canEditTasks}
          currentUserId={user?.id ?? null}
          onClose={() => setSelectedTaskId(null)}
          onTaskUpdated={() => {
            void queryClient.invalidateQueries({ queryKey: ['tasks', orgId, activeProjectId] });
          }}
          onSelectTask={(taskId) => setSelectedTaskId(taskId)}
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
