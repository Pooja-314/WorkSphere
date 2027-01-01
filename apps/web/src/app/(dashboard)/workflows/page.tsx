'use client';

import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRightLeft,
  Bell,
  Clock,
  FilePlus2,
  MessageSquare,
  Plus,
  UserCheck,
  Webhook,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { z } from 'zod';
import { RunStrip } from '@/components/RunStrip';
import { Switch } from '@/components/Switch';
import {
  EmptyState,
  ErrorState,
  FormError,
  LoadingState,
  StatusBadge,
} from '@/components/StateViews';
import {
  Button,
  ConfirmButton,
  cx,
  Field,
  Input,
  PageHeader,
  Pagination,
  Panel,
  Select,
} from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage, formatDateTime, humanize } from '@/lib/format';
import { useMembers, useProjectOptions } from '@/lib/queries';
import { canReadWorkflows, canWriteWorkflows } from '@/lib/rbac';
import { TASK_STATUSES } from '@/lib/taskFilterPersistence';
import { toast } from '@/lib/toast';
import {
  TASK_PRIORITIES,
  type PaginationMeta,
  type WorkflowActionType,
  type WorkflowExecutionDto,
  type WorkflowRuleDto,
  type WorkflowTriggerType,
} from '@/lib/types';
import { describeRule } from '@/lib/workflowText';

const PAGE_SIZE = 25;
const RUNS_PAGE_SIZE = 10;

const TRIGGERS: Record<WorkflowTriggerType, string> = {
  TASK_CREATED: 'A task is created',
  TASK_STATUS_CHANGED: 'A task changes status',
  TASK_OVERDUE: 'A task becomes overdue',
};
const ACTIONS: Record<WorkflowActionType, string> = {
  SEND_NOTIFICATION: 'Send a notification',
  ASSIGN_USER: 'Assign the task',
  DISPATCH_WEBHOOK: 'Call a web address',
};

const httpUrl = (value: string): boolean => {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

const ruleSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Rule name must be at least 2 characters')
      .max(120, 'Rule name must be at most 120 characters'),
    triggerType: z.enum(['TASK_CREATED', 'TASK_STATUS_CHANGED', 'TASK_OVERDUE']),
    status: z.string(),
    priority: z.string(),
    projectId: z.string(),
    actionType: z.enum(['SEND_NOTIFICATION', 'ASSIGN_USER', 'DISPATCH_WEBHOOK']),
    recipient: z.string(),
    title: z.string().trim().max(200, 'Notification title must be at most 200 characters'),
    body: z.string().trim().max(2000, 'Notification body must be at most 2000 characters'),
    assigneeId: z.string(),
    targetUrl: z.string().trim().max(500, 'The web address is too long'),
  })
  .superRefine((data, ctx) => {
    const need = (ok: boolean, path: string, message: string) => {
      if (!ok) ctx.addIssue({ code: 'custom', path: [path], message });
    };
    if (data.actionType === 'SEND_NOTIFICATION') {
      need(data.title.length > 0, 'title', 'Notification title is required');
      need(data.body.length > 0, 'body', 'Notification body is required');
    } else if (data.actionType === 'ASSIGN_USER') {
      need(data.assigneeId !== '', 'assigneeId', 'Choose who the task goes to');
    } else {
      need(
        httpUrl(data.targetUrl),
        'targetUrl',
        'Enter a full web address, starting with https://',
      );
    }
  });

type RuleForm = z.infer<typeof ruleSchema>;

const EMPTY_FORM: RuleForm = {
  name: '',
  triggerType: 'TASK_STATUS_CHANGED',
  status: '',
  priority: '',
  projectId: '',
  actionType: 'SEND_NOTIFICATION',
  recipient: '',
  title: 'Task status updated',
  body: 'A task you are assigned to has changed status.',
  assigneeId: '',
  targetUrl: '',
};

function toRequest(form: RuleForm) {
  const statusField = form.triggerType === 'TASK_STATUS_CHANGED' ? 'newStatus' : 'status';
  const rules = [
    { field: statusField, value: form.status },
    { field: 'priority', value: form.priority },
    { field: 'projectId', value: form.projectId },
  ]
    .filter((rule) => rule.value)
    .map((rule) => ({ ...rule, operator: 'eq' }));

  const actionConfig =
    form.actionType === 'SEND_NOTIFICATION'
      ? {
          ...(form.recipient ? { recipientUserId: form.recipient } : { notifyAssignee: true }),
          title: form.title,
          body: form.body,
        }
      : form.actionType === 'ASSIGN_USER'
        ? { assigneeId: form.assigneeId }
        : { targetUrl: form.targetUrl, eventName: 'workflow.triggered' };

  return {
    name: form.name,
    triggerType: form.triggerType,
    conditions: { match: 'ALL', rules },
    actionType: form.actionType,
    actionConfig,
    isActive: true,
  };
}

function RuleBuilder({ orgId }: { orgId: string }) {
  const queryClient = useQueryClient();
  const { activeMembers } = useMembers(orgId);
  const { projects } = useProjectOptions(orgId);
  const [form, setForm] = useState<RuleForm>(EMPTY_FORM);
  const [errors, setErrors] = useState<Partial<Record<keyof RuleForm, string[]>>>({});
  const [formError, setFormError] = useState<string | null>(null);

  const bind = <K extends keyof RuleForm>(key: K) => ({
    value: form[key],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
      setForm((prev) => ({ ...prev, [key]: e.target.value })),
  });

  const create = useMutation({
    mutationFn: (values: RuleForm) =>
      apiClient.post(`/organizations/${orgId}/workflows`, toRequest(values)),
    onSuccess: async () => {
      setForm(EMPTY_FORM);
      toast.success('Rule created. It is on.');
      await queryClient.invalidateQueries({ queryKey: ['workflows', orgId] });
    },
    onError: (err) => setFormError(errorMessage(err, 'Failed to create workflow rule')),
  });

  const people = activeMembers.map((m) => (
    <option key={m.userId} value={m.userId}>
      {m.fullName}
    </option>
  ));

  return (
    <Panel title="New rule">
      <form
        noValidate
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          const parsed = ruleSchema.safeParse(form);
          setErrors(parsed.success ? {} : parsed.error.flatten().fieldErrors);
          setFormError(null);
          if (parsed.success) create.mutate(parsed.data);
        }}
      >
        <Field label="Workflow rule name" error={errors.name?.[0]} className="max-w-md">
          <Input maxLength={120} {...bind('name')} />
        </Field>

        <div className="grid items-stretch xl:grid-cols-[minmax(0,1fr)_2.5rem_minmax(0,1fr)]">
          <fieldset className="well min-w-0 p-4 pt-3">
            <legend className="sr-only">When this happens</legend>
            <p aria-hidden="true" className="mb-3 text-base font-semibold">
              When
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Trigger type">
                <Select className="w-full" {...bind('triggerType')}>
                  {Object.entries(TRIGGERS).map(([value, text]) => (
                    <option key={value} value={value}>
                      {text}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field
                label={
                  form.triggerType === 'TASK_STATUS_CHANGED' ? 'Only to status' : 'Only with status'
                }
              >
                <Select className="w-full" {...bind('status')}>
                  <option value="">Any status</option>
                  {TASK_STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {humanize(s)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Only with priority">
                <Select className="w-full" {...bind('priority')}>
                  <option value="">Any priority</option>
                  {TASK_PRIORITIES.map((p) => (
                    <option key={p} value={p}>
                      {humanize(p)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Only in project">
                <Select className="w-full" {...bind('projectId')}>
                  <option value="">Any project</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          </fieldset>
          <div
            aria-hidden="true"
            className="mx-auto h-6 w-2 bg-line-strong/50 xl:my-auto xl:h-2 xl:w-full"
          />
          <fieldset className="well min-w-0 p-4 pt-3">
            <legend className="sr-only">Then do this</legend>
            <p aria-hidden="true" className="mb-3 text-base font-semibold">
              Then
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Action type">
                <Select className="w-full" {...bind('actionType')}>
                  {Object.entries(ACTIONS).map(([value, text]) => (
                    <option key={value} value={value}>
                      {text}
                    </option>
                  ))}
                </Select>
              </Field>
              {form.actionType === 'SEND_NOTIFICATION' && (
                <>
                  <Field label="Send to">
                    <Select className="w-full" {...bind('recipient')}>
                      <option value="">Whoever has the task</option>
                      {people}
                    </Select>
                  </Field>
                  <Field label="Notification title" error={errors.title?.[0]}>
                    <Input maxLength={200} {...bind('title')} />
                  </Field>
                  <Field label="Notification body" error={errors.body?.[0]}>
                    <Input maxLength={2000} {...bind('body')} />
                  </Field>
                </>
              )}
              {form.actionType === 'ASSIGN_USER' && (
                <Field label="Assign to" error={errors.assigneeId?.[0]}>
                  <Select className="w-full" {...bind('assigneeId')}>
                    <option value="">Choose a person</option>
                    {people}
                  </Select>
                </Field>
              )}
              {form.actionType === 'DISPATCH_WEBHOOK' && (
                <Field
                  label="Web address"
                  error={errors.targetUrl?.[0]}
                  hint="Gets the task as JSON. Sent once and not signed. For signed deliveries with retries, use Webhooks."
                  className="sm:col-span-2"
                >
                  <Input type="url" maxLength={500} {...bind('targetUrl')} />
                </Field>
              )}
            </div>
          </fieldset>
        </div>
        <FormError>{formError}</FormError>
        <Button type="submit" pending={create.isPending}>
          <Plus className="h-4 w-4" aria-hidden={true} />
          Create rule
        </Button>
      </form>
    </Panel>
  );
}

const TRIGGER_ICONS: Record<string, LucideIcon> = {
  TASK_CREATED: FilePlus2,
  TASK_STATUS_CHANGED: ArrowRightLeft,
  TASK_OVERDUE: Clock,
  TASK_ASSIGNED: UserCheck,
  COMMENT_ADDED: MessageSquare,
};
const ACTION_ICONS: Record<string, LucideIcon> = {
  SEND_NOTIFICATION: Bell,
  ASSIGN_USER: UserCheck,
  DISPATCH_WEBHOOK: Webhook,
};

/** What starts the rule, joined to what it does. The rail is broken while the rule is off. */
function RuleMark({ rule }: { rule: WorkflowRuleDto }) {
  const From = TRIGGER_ICONS[rule.triggerType] ?? Zap;
  const To = ACTION_ICONS[rule.actionType] ?? Zap;
  return (
    <span aria-hidden="true" className="flex items-center pt-0.5 max-sm:hidden">
      <span className="key flex h-9 w-9 items-center justify-center rounded text-ink-2">
        <From className="h-4 w-4" strokeWidth={1.75} />
      </span>
      <span
        className={cx(
          'h-1.5 w-5',
          rule.isActive
            ? 'bg-done'
            : 'bg-[repeating-linear-gradient(90deg,rgb(var(--line-strong))_0_4px,transparent_4px_8px)]',
        )}
      />
      <span className="key flex h-9 w-9 items-center justify-center rounded text-ink-2">
        <To className="h-4 w-4" strokeWidth={1.75} />
      </span>
    </span>
  );
}

function RunHistory({ orgId, rule }: { orgId: string; rule: WorkflowRuleDto }) {
  const [offset, setOffset] = useState(0);
  const { data, isPending, error, refetch } = useQuery({
    queryKey: ['workflow-executions', orgId, rule.id, offset],
    queryFn: () =>
      apiClient.get<{ executions: WorkflowExecutionDto[]; pagination?: PaginationMeta }>(
        `/organizations/${orgId}/workflows/${rule.id}/executions?limit=${RUNS_PAGE_SIZE}&offset=${offset}`,
      ),
  });
  const runs = data?.executions ?? [];
  return (
    <Panel title="Runs" description={rule.name} aria-label="Workflow execution history" flush>
      {isPending ? (
        <LoadingState label="Loading runs..." rows={3} />
      ) : error ? (
        <div className="p-4">
          <ErrorState
            message={errorMessage(error, 'Failed to load runs')}
            onRetry={() => void refetch()}
          />
        </div>
      ) : runs.length === 0 ? (
        <EmptyState
          title="Not run yet"
          description="Each time this rule runs, the result shows here."
        />
      ) : (
        <>
          <RunStrip
            results={runs.map((run) => ({
              id: run.id,
              ok: run.status === 'SUCCEEDED' ? true : run.status === 'FAILED' ? false : null,
              label: `${humanize(run.status)}, ${formatDateTime(run.createdAt)}`,
            }))}
          />
          <ul className="divide-y divide-line">
            {runs.map((run) => (
              <li key={run.id} className="px-4 py-2.5">
                <div className="flex items-center justify-between gap-3">
                  <StatusBadge value={run.status} />
                  <span className="text-xs text-ink-3">{formatDateTime(run.createdAt)}</span>
                </div>
                {run.errorMessage && (
                  <p className="mt-1 break-words text-xs text-bad">{run.errorMessage}</p>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {data?.pagination && <Pagination {...data.pagination} onChange={setOffset} noun="Run" />}
    </Panel>
  );
}

export default function WorkflowsPage() {
  const { activeOrganization, activeRole } = useAuth();
  const orgId = activeOrganization?.id;
  const queryClient = useQueryClient();
  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const canRead = canReadWorkflows(activeRole);
  const canWrite = canWriteWorkflows(activeRole);
  const { nameOf } = useMembers(orgId);
  const { names: projectNames } = useProjectOptions(orgId);

  const { data, isPending, error, refetch } = useQuery({
    queryKey: ['workflows', orgId, offset],
    queryFn: () =>
      apiClient.get<{ workflows: WorkflowRuleDto[]; pagination?: PaginationMeta }>(
        `/organizations/${orgId}/workflows?limit=${PAGE_SIZE}&offset=${offset}`,
      ),
    enabled: Boolean(orgId && canRead),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['workflows', orgId] });

  const toggle = useMutation({
    mutationFn: (rule: WorkflowRuleDto) =>
      apiClient.patch(`/organizations/${orgId}/workflows/${rule.id}`, { isActive: !rule.isActive }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiClient.delete(`/organizations/${orgId}/workflows/${id}`),
    onSuccess: async () => {
      toast.success('Rule deleted.');
      setOffset(0);
      await refresh();
    },
  });

  if (!canRead) {
    return (
      <ErrorState
        title="Access restricted"
        message="Owners, project managers and auditors can see workflow rules."
      />
    );
  }

  const rules = data?.workflows ?? [];
  const selected = rules.find((rule) => rule.id === selectedRuleId) ?? rules[0];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Workflows"
        object="workflows"
        description="Rules that act on tasks by themselves, usually within a few seconds."
      />
      {canWrite && orgId && <RuleBuilder orgId={orgId} />}

      {error ? (
        <ErrorState
          title="Rules could not be loaded"
          message={errorMessage(error, 'Failed to load workflows')}
          onRetry={() => void refetch()}
        />
      ) : (
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <Panel title="Rules" flush>
            {isPending ? (
              <LoadingState label="Loading workflow rules..." />
            ) : rules.length === 0 ? (
              <EmptyState
                title="No rules yet"
                description={
                  canWrite
                    ? 'For example: when a task becomes overdue, notify whoever has it.'
                    : 'Rules created by owners and project managers show here.'
                }
              />
            ) : (
              <ul className="divide-y divide-line">
                {rules.map((rule) => (
                  <li
                    key={rule.id}
                    className={cx('px-4 py-3', rule.id === selected?.id && 'bg-accent-soft')}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <RuleMark rule={rule} />
                      <button
                        type="button"
                        aria-pressed={rule.id === selected?.id}
                        onClick={() => setSelectedRuleId(rule.id)}
                        className="min-w-0 flex-1 rounded-sm text-left"
                      >
                        <span className="block break-words font-medium">{rule.name}</span>
                        <span className="block break-words text-ink-2">
                          {describeRule(rule, {
                            person: nameOf,
                            project: (id) => projectNames.get(id) ?? 'a deleted project',
                          })}
                        </span>
                      </button>
                      {canWrite ? (
                        <Switch
                          on={rule.isActive}
                          label={`Turn ${rule.isActive ? 'off' : 'on'} ${rule.name}`}
                          disabled={toggle.isPending}
                          onClick={() => toggle.mutate(rule)}
                        />
                      ) : (
                        <span className="text-ink-2">{rule.isActive ? 'On' : 'Off'}</span>
                      )}
                    </div>
                    {canWrite && (
                      <div className="mt-2 flex gap-2">
                        <ConfirmButton
                          aria-label={`Delete rule ${rule.name}`}
                          title={`Delete “${rule.name}”?`}
                          message="The rule stops running and its run history is deleted with it. To pause it, turn it off instead."
                          confirmLabel="Delete rule"
                          disabled={remove.isPending}
                          onConfirm={() => remove.mutate(rule.id)}
                        >
                          Delete
                        </ConfirmButton>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {data?.pagination && (
              <Pagination {...data.pagination} onChange={setOffset} noun="Rule" />
            )}
          </Panel>
          {selected && orgId && <RunHistory key={selected.id} orgId={orgId} rule={selected} />}
        </div>
      )}
    </div>
  );
}
