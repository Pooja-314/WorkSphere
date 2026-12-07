'use client';

import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Power } from 'lucide-react';
import { z } from 'zod';
import { EmptyState, ErrorState, LoadingState, StatusBadge } from '@/components/StateViews';
import { apiClient, ApiError } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { canReadWorkflows, canWriteWorkflows } from '@/lib/rbac';
import type {
  WorkflowActionType,
  WorkflowExecutionDto,
  WorkflowRuleDto,
  WorkflowTriggerType,
} from '@/lib/types';

const workflowFormSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Rule name must be at least 2 characters')
      .max(120, 'Rule name must be at most 120 characters'),
    triggerType: z.enum(['TASK_CREATED', 'TASK_STATUS_CHANGED', 'TASK_OVERDUE']),
    actionType: z.enum(['SEND_NOTIFICATION', 'DISPATCH_WEBHOOK']),
    notifTitle: z.string().trim().max(150, 'Notification title must be at most 150 characters'),
    notifBody: z.string().trim().max(1000, 'Notification body must be at most 1000 characters'),
  })
  .superRefine((data, ctx) => {
    if (data.actionType === 'SEND_NOTIFICATION') {
      if (data.notifTitle.length < 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['notifTitle'],
          message: 'Notification title is required',
        });
      }
      if (data.notifBody.length < 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['notifBody'],
          message: 'Notification body is required',
        });
      }
    }
  });

type WorkflowFormValues = z.infer<typeof workflowFormSchema>;
type WorkflowFieldErrors = Partial<Record<keyof WorkflowFormValues, string>>;

export default function WorkflowsPage() {
  const { activeOrganization, activeRole } = useAuth();
  const orgId = activeOrganization?.id;
  const queryClient = useQueryClient();

  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [triggerType, setTriggerType] = useState<WorkflowTriggerType>('TASK_STATUS_CHANGED');
  const [actionType, setActionType] = useState<WorkflowActionType>('SEND_NOTIFICATION');
  const [notifTitle, setNotifTitle] = useState('Task status updated');
  const [notifBody, setNotifBody] = useState('A workflow rule was triggered.');
  const [fieldErrors, setFieldErrors] = useState<WorkflowFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  const canRead = canReadWorkflows(activeRole);
  const canWrite = canWriteWorkflows(activeRole);

  const {
    data: workflowsRes,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['workflows', orgId],
    queryFn: () =>
      apiClient.get<{ workflows: WorkflowRuleDto[] }>(`/organizations/${orgId}/workflows?limit=50`),
    enabled: Boolean(orgId && canRead),
  });

  const workflows = workflowsRes?.workflows ?? [];
  const activeRuleId = selectedRuleId ?? workflows[0]?.id ?? null;

  const { data: executionsRes, isLoading: execLoading } = useQuery({
    queryKey: ['workflow-executions', orgId, activeRuleId],
    queryFn: () =>
      apiClient.get<{ executions: WorkflowExecutionDto[] }>(
        `/organizations/${orgId}/workflows/${activeRuleId}/executions?limit=25`,
      ),
    enabled: Boolean(orgId && activeRuleId && canRead),
  });

  const createMutation = useMutation({
    mutationFn: (values: WorkflowFormValues) =>
      apiClient.post<{ workflow: WorkflowRuleDto }>(`/organizations/${orgId}/workflows`, {
        name: values.name,
        triggerType: values.triggerType,
        conditions: { match: 'ALL', rules: [] },
        actionType: values.actionType,
        actionConfig:
          values.actionType === 'SEND_NOTIFICATION'
            ? {
                notifyAssignee: true,
                title: values.notifTitle,
                body: values.notifBody,
                sendEmail: false,
              }
            : { targetUrl: 'https://example.com/webhook', eventName: 'workflow.triggered' },
        isActive: true,
      }),
    onSuccess: async () => {
      setName('');
      setFieldErrors({});
      setFormError(null);
      await queryClient.invalidateQueries({ queryKey: ['workflows', orgId] });
    },
    onError: (err) => {
      setFormError(err instanceof ApiError ? err.message : 'Failed to create workflow rule');
    },
  });

  const toggleMutation = useMutation({
    mutationFn: (rule: WorkflowRuleDto) =>
      apiClient.patch<{ workflow: WorkflowRuleDto }>(
        `/organizations/${orgId}/workflows/${rule.id}`,
        { isActive: !rule.isActive },
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['workflows', orgId] });
    },
  });

  if (!canRead) {
    return (
      <ErrorState
        title="Access Restricted"
        message="Workflow automation rules are visible to Organization Owners, Project Managers, and Auditors."
      />
    );
  }

  const handleCreate = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const parsed = workflowFormSchema.safeParse({
      name,
      triggerType,
      actionType,
      notifTitle,
      notifBody,
    });
    if (!parsed.success) {
      const nextErrors: WorkflowFieldErrors = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0] as keyof WorkflowFormValues | undefined;
        if (key && !nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setFieldErrors(nextErrors);
      setFormError(parsed.error.issues[0]?.message ?? 'Please fix the workflow form errors');
      return;
    }
    setFieldErrors({});
    setFormError(null);
    createMutation.mutate(parsed.data);
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">
          Workflow Automation
        </h1>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Event-driven automation rules executed asynchronously via the BullMQ worker.
        </p>
      </div>

      {canWrite && (
        <form
          onSubmit={handleCreate}
          noValidate
          className="grid gap-3 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900 md:grid-cols-4"
        >
          <input
            type="text"
            aria-label="Workflow rule name"
            aria-invalid={Boolean(fieldErrors.name)}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Rule name (e.g. Notify on Done)"
            className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          />
          <select
            aria-label="Trigger type"
            aria-invalid={Boolean(fieldErrors.triggerType)}
            value={triggerType}
            onChange={(e) => setTriggerType(e.target.value as WorkflowTriggerType)}
            className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          >
            <option value="TASK_CREATED">TASK_CREATED</option>
            <option value="TASK_STATUS_CHANGED">TASK_STATUS_CHANGED</option>
            <option value="TASK_OVERDUE">TASK_OVERDUE</option>
          </select>
          <select
            aria-label="Action type"
            aria-invalid={Boolean(fieldErrors.actionType)}
            value={actionType}
            onChange={(e) => setActionType(e.target.value as WorkflowActionType)}
            className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          >
            <option value="SEND_NOTIFICATION">SEND_NOTIFICATION</option>
            <option value="DISPATCH_WEBHOOK">DISPATCH_WEBHOOK</option>
          </select>
          <button
            type="submit"
            disabled={createMutation.isPending}
            className="inline-flex items-center justify-center gap-1.5 rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
          >
            <Plus className="h-4 w-4" aria-hidden={true} />
            Create Rule
          </button>
          {actionType === 'SEND_NOTIFICATION' && (
            <div className="grid gap-2 md:col-span-4 md:grid-cols-2">
              <input
                type="text"
                aria-label="Notification title"
                aria-invalid={Boolean(fieldErrors.notifTitle)}
                value={notifTitle}
                onChange={(e) => setNotifTitle(e.target.value)}
                placeholder="Notification title"
                className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
              <input
                type="text"
                aria-label="Notification body"
                aria-invalid={Boolean(fieldErrors.notifBody)}
                value={notifBody}
                onChange={(e) => setNotifBody(e.target.value)}
                placeholder="Notification body"
                className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>
          )}
          {formError && (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400 md:col-span-4">
              {formError}
            </p>
          )}
        </form>
      )}

      {isLoading ? (
        <LoadingState label="Loading workflow rules..." />
      ) : error ? (
        <ErrorState
          message={error instanceof Error ? error.message : 'Failed to load workflows'}
          onRetry={() => void refetch()}
        />
      ) : workflows.length === 0 ? (
        <EmptyState
          title="No workflow rules configured"
          description="Create an automation rule above to react to task lifecycle events."
        />
      ) : (
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="space-y-3 lg:col-span-2">
            {workflows.map((rule) => (
              <div
                key={rule.id}
                onClick={() => setSelectedRuleId(rule.id)}
                className={`cursor-pointer rounded-xl border p-4 transition-colors ${
                  rule.id === activeRuleId
                    ? 'border-brand-500 bg-brand-50/40 dark:bg-brand-600/10'
                    : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                      {rule.name}
                    </h2>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      Trigger: <span className="font-mono">{rule.triggerType}</span> → Action:{' '}
                      <span className="font-mono">{rule.actionType}</span>
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <StatusBadge value={rule.isActive ? 'ACTIVE' : 'ARCHIVED'} />
                    {canWrite && (
                      <button
                        type="button"
                        aria-label={`${rule.isActive ? 'Disable' : 'Enable'} ${rule.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleMutation.mutate(rule);
                        }}
                        className="rounded-md border border-slate-300 p-1.5 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                      >
                        <Power className="h-4 w-4" aria-hidden={true} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>

          <section
            aria-label="Workflow execution history"
            className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
          >
            <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Execution History
            </h2>
            {execLoading ? (
              <p className="mt-4 text-sm text-slate-500">Loading executions...</p>
            ) : (executionsRes?.executions?.length ?? 0) === 0 ? (
              <p className="mt-4 text-sm text-slate-500 dark:text-slate-400">
                No executions recorded for this rule yet.
              </p>
            ) : (
              <ul className="mt-4 space-y-2.5">
                {executionsRes!.executions.map((ex) => (
                  <li
                    key={ex.id}
                    className="rounded-lg border border-slate-200 p-3 text-xs dark:border-slate-800"
                  >
                    <div className="flex items-center justify-between">
                      <StatusBadge value={ex.status} />
                      <span className="text-slate-500">
                        {new Date(ex.createdAt).toLocaleString()}
                      </span>
                    </div>
                    {ex.errorMessage && (
                      <p className="mt-1.5 text-red-600 dark:text-red-400">{ex.errorMessage}</p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
