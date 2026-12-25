'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { z } from 'zod';
import type { AnalyticsOverviewResponse } from '@/app/(dashboard)/analytics/page';
import { IsoStack } from '@/components/IsoStack';
import { MilestoneTrack } from '@/components/MilestoneTrack';
import {
  EmptyState,
  ErrorState,
  FormError,
  LoadingState,
  StatusBadge,
} from '@/components/StateViews';
import {
  Button,
  buttonClass,
  ConfirmButton,
  cx,
  Dialog,
  DialogHeader,
  Field,
  Input,
  PageHeader,
  Pagination,
  Panel,
  SearchInput,
  Select,
  Textarea,
} from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage, formatDate, fromDateInput, humanize } from '@/lib/format';
import { projectParts } from '@/lib/projectParts';
import { getAll } from '@/lib/queries';
import { canWriteProjects } from '@/lib/rbac';
import { toast } from '@/lib/toast';
import type { MilestoneDto, PaginationMeta, ProjectDto, ProjectStatus, TeamDto } from '@/lib/types';
import { toQuery, useUrlState } from '@/lib/useUrlState';

const PAGE_SIZE = 20;

/** Mirrors the transitions the API accepts. */
const NEXT_STATUSES: Record<ProjectStatus, ProjectStatus[]> = {
  ACTIVE: ['ACTIVE', 'ON_HOLD', 'COMPLETED', 'ARCHIVED'],
  ON_HOLD: ['ON_HOLD', 'ACTIVE', 'ARCHIVED'],
  COMPLETED: ['COMPLETED', 'ACTIVE', 'ARCHIVED'],
  ARCHIVED: ['ARCHIVED', 'ACTIVE'],
};
const PROJECT_STATUSES = Object.keys(NEXT_STATUSES) as ProjectStatus[];

const projectSchema = z.object({
  name: z.string().trim().min(2, 'Project name must be at least 2 characters').max(150),
  description: z.string().trim().max(2000),
  teamId: z.string(),
});

const milestoneSchema = z.object({
  title: z.string().trim().min(2, 'Milestone title must be at least 2 characters').max(150),
  description: z.string().trim().max(2000),
  dueDate: z.string(),
});

function ProjectDialog({
  orgId,
  project,
  onClose,
  onSaved,
}: {
  orgId: string;
  project?: ProjectDto;
  onClose: () => void;
  onSaved: (project: ProjectDto) => void;
}) {
  const [name, setName] = useState(project?.name ?? '');
  const [description, setDescription] = useState(project?.description ?? '');
  const [teamId, setTeamId] = useState(project?.teamId ?? '');
  const [status, setStatus] = useState<ProjectStatus>(project?.status ?? 'ACTIVE');
  const [formError, setFormError] = useState<string | null>(null);

  const teams = useQuery({
    queryKey: ['organization-teams', orgId, 'options'],
    queryFn: () => getAll<'teams', TeamDto>(`/organizations/${orgId}/teams`, 'teams'),
  });

  const save = useMutation({
    mutationFn: (values: z.infer<typeof projectSchema>) => {
      const body = {
        name: values.name,
        description: values.description || null,
        teamId: values.teamId || null,
        status,
      };
      return project
        ? apiClient.patch<{ project: ProjectDto }>(
            `/organizations/${orgId}/projects/${project.id}`,
            body,
          )
        : apiClient.post<{ project: ProjectDto }>(`/organizations/${orgId}/projects`, body);
    },
    onSuccess: (res) => {
      toast.success(project ? 'Project saved.' : `Created “${res.project.name}”.`);
      onSaved(res.project);
    },
    onError: (err) => setFormError(errorMessage(err, 'The project could not be saved.')),
  });

  const title = project ? 'Edit project' : 'New project';
  return (
    <Dialog label={title} onClose={onClose} dismissOnBackdrop={false}>
      <DialogHeader title={title} />
      <form
        noValidate
        className="space-y-4 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          const parsed = projectSchema.safeParse({ name, description, teamId });
          if (!parsed.success) {
            setFormError(parsed.error.issues[0]!.message);
            return;
          }
          setFormError(null);
          save.mutate(parsed.data);
        }}
      >
        <FormError>{formError}</FormError>
        <Field label="Project name">
          <Input
            id="project-name"
            autoFocus
            maxLength={150}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field
          label="Description"
          hint="Optional. What the project is for and what counts as done."
        >
          <Textarea
            id="project-description"
            maxLength={2000}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Team">
            <Select className="w-full" value={teamId} onChange={(e) => setTeamId(e.target.value)}>
              <option value="">No team</option>
              {teams.data?.teams.map((team) => (
                <option key={team.id} value={team.id}>
                  {team.name}
                </option>
              ))}
            </Select>
          </Field>
          {project && (
            <Field label="Status">
              <Select
                className="w-full"
                value={status}
                onChange={(e) => setStatus(e.target.value as ProjectStatus)}
              >
                {NEXT_STATUSES[project.status].map((s) => (
                  <option key={s} value={s}>
                    {humanize(s)}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" pending={save.isPending}>
            {project ? 'Save project' : 'Create project'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function Milestones({
  orgId,
  projectId,
  canWrite,
}: {
  orgId: string;
  projectId: string;
  canWrite: boolean;
}) {
  const queryClient = useQueryClient();
  const base = `/organizations/${orgId}/projects/${projectId}/milestones`;
  const queryKey = ['milestones', orgId, projectId];
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const { data, isPending, error, refetch } = useQuery({
    queryKey,
    queryFn: () => getAll<'milestones', MilestoneDto>(base, 'milestones'),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey });

  const create = useMutation({
    mutationFn: (values: z.infer<typeof milestoneSchema>) =>
      apiClient.post(base, {
        title: values.title,
        description: values.description || undefined,
        dueDate: fromDateInput(values.dueDate),
      }),
    onSuccess: async () => {
      setTitle('');
      setDescription('');
      setDueDate('');
      await refresh();
    },
    onError: (err) => setFormError(errorMessage(err, 'Failed to create milestone')),
  });
  const setStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: MilestoneDto['status'] }) =>
      apiClient.patch(`${base}/${id}`, { status }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiClient.delete(`${base}/${id}`),
    onSuccess: refresh,
  });

  const milestones = data?.milestones ?? [];
  return (
    <Panel title="Milestones" aria-label="Project milestones" flush>
      {isPending ? (
        <LoadingState label="Loading milestones..." rows={2} />
      ) : error ? (
        <div className="p-4">
          <ErrorState
            message={errorMessage(error, 'Failed to load milestones')}
            onRetry={() => void refetch()}
          />
        </div>
      ) : milestones.length === 0 ? (
        <p className="px-4 py-3 text-ink-2">
          No milestones yet. Use them for dates the whole project works towards.
        </p>
      ) : (
        <>
          <MilestoneTrack milestones={milestones} />
          <ul className="divide-y divide-line border-t border-line">
            {milestones.map((m) => (
              <li key={m.id} className="flex items-center gap-3 py-1.5 pl-4 pr-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{m.title}</p>
                  {m.description && <p className="break-words text-ink-2">{m.description}</p>}
                  <p className="text-xs text-ink-3">
                    {m.dueDate ? `Due ${formatDate(m.dueDate)}` : 'No date'}
                  </p>
                </div>
                {canWrite ? (
                  <>
                    <Select
                      aria-label={`Status for milestone ${m.title}`}
                      value={m.status}
                      disabled={setStatus.isPending}
                      onChange={(e) =>
                        setStatus.mutate({
                          id: m.id,
                          status: e.target.value as MilestoneDto['status'],
                        })
                      }
                    >
                      {(['OPEN', 'COMPLETED', 'ARCHIVED'] as const).map((s) => (
                        <option key={s} value={s}>
                          {humanize(s)}
                        </option>
                      ))}
                    </Select>
                    <ConfirmButton
                      iconLabel={`Delete milestone ${m.title}`}
                      title="Delete this milestone?"
                      message={`“${m.title}” will be deleted. A milestone that still has tasks cannot be deleted.`}
                      confirmLabel="Delete milestone"
                      disabled={remove.isPending}
                      onConfirm={() => remove.mutate(m.id)}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden={true} />
                    </ConfirmButton>
                  </>
                ) : (
                  <StatusBadge value={m.status} />
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {canWrite && (
        <form
          noValidate
          className="space-y-2 border-t border-line p-4"
          onSubmit={(e) => {
            e.preventDefault();
            const parsed = milestoneSchema.safeParse({ title, description, dueDate });
            setFormError(parsed.success ? null : parsed.error.issues[0]!.message);
            if (parsed.success) create.mutate(parsed.data);
          }}
        >
          <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
            <Input
              aria-label="Milestone title"
              maxLength={150}
              placeholder="Add a milestone"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <Input
              type="date"
              aria-label="Milestone due date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
            />
            <Button type="submit" variant="secondary" pending={create.isPending}>
              <Plus className="h-4 w-4" aria-hidden={true} />
              Add milestone
            </Button>
          </div>
          <Input
            aria-label="Milestone description"
            maxLength={2000}
            placeholder="Description (optional)"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
          <FormError>{formError}</FormError>
        </form>
      )}
    </Panel>
  );
}

export default function ProjectsPage() {
  const { activeOrganization, activeRole } = useAuth();
  const orgId = activeOrganization?.id;
  const queryClient = useQueryClient();
  const url = useUrlState();
  const [dialog, setDialog] = useState<'new' | 'edit' | null>(null);
  const canWrite = canWriteProjects(activeRole);

  const listQuery = toQuery({
    limit: PAGE_SIZE,
    offset: url.offset || undefined,
    search: url.get('q'),
    status: url.get('status'),
  });
  const { data, isPending, error, refetch } = useQuery({
    queryKey: ['projects', orgId, 'list', listQuery],
    queryFn: () =>
      apiClient.get<{ projects: ProjectDto[]; pagination: PaginationMeta }>(
        `/organizations/${orgId}/projects?${listQuery}`,
      ),
    enabled: Boolean(orgId),
    placeholderData: keepPreviousData,
  });
  // The same figures the Analytics page uses. Without them the cards simply have no stack.
  const analytics = useQuery({
    queryKey: ['analytics-overview', orgId],
    queryFn: () =>
      apiClient.get<AnalyticsOverviewResponse>(`/organizations/${orgId}/analytics/overview`),
    enabled: Boolean(orgId),
    retry: false,
  });
  const healthOf = (id: string) =>
    analytics.data?.projectHealth?.find((entry) => entry.projectId === id)?.health;

  const projects = data?.projects ?? [];
  const selected = projects.find((p) => p.id === url.get('project')) ?? projects[0];

  const refreshProjects = () => queryClient.invalidateQueries({ queryKey: ['projects', orgId] });

  const remove = useMutation({
    mutationFn: (id: string) => apiClient.delete(`/organizations/${orgId}/projects/${id}`),
    onSuccess: async () => {
      toast.success('Project deleted.');
      url.set({ project: '' });
      await refreshProjects();
    },
  });

  const isFiltered = Boolean(url.get('q') || url.get('status'));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Projects"
        object="projects"
        description="Each stack shows how much of a project is finished, open and blocked."
        actions={
          canWrite && (
            <Button onClick={() => setDialog('new')}>
              <Plus className="h-4 w-4" aria-hidden={true} />
              New project
            </Button>
          )
        }
      />

      {error ? (
        <ErrorState
          title="Projects could not be loaded"
          message={errorMessage(error, 'Failed to load projects')}
          onRetry={() => void refetch()}
        />
      ) : (
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <Panel aria-label="Project list" flush>
            <div className="flex gap-2 border-b border-line p-3">
              <SearchInput
                label="Search projects"
                value={url.get('q')}
                onSearch={(q) => url.set({ q, project: '' })}
                className="min-w-0 flex-1"
              />
              <Select
                aria-label="Filter projects by status"
                value={url.get('status')}
                onChange={(e) => url.set({ status: e.target.value, project: '' })}
              >
                <option value="">Any status</option>
                {PROJECT_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {humanize(s)}
                  </option>
                ))}
              </Select>
            </div>
            {isPending ? (
              <LoadingState label="Loading projects..." />
            ) : projects.length === 0 ? (
              isFiltered ? (
                <EmptyState
                  title="No projects match"
                  description="Try a different name or status."
                  action={
                    <Button variant="secondary" onClick={() => url.set({ q: '', status: '' })}>
                      Clear filters
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  title="No projects yet"
                  description={
                    canWrite
                      ? 'Create a project to start adding tasks and milestones.'
                      : 'Projects appear here when an owner or project manager creates one.'
                  }
                />
              )
            ) : (
              <ul className="grid grid-cols-1 gap-3 p-3">
                {projects.map((project) => {
                  const isSelected = project.id === selected?.id;
                  const health = healthOf(project.id);
                  return (
                    <li key={project.id}>
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => url.set({ project: project.id, offset: url.get('offset') })}
                        className={cx(
                          'plate tilt group flex min-h-[5.5rem] w-full items-center gap-4 py-2 pl-4 pr-4 text-left',
                          isSelected &&
                            'bg-accent-soft outline outline-2 -outline-offset-1 outline-accent',
                        )}
                      >
                        {health && <IsoStack parts={projectParts(health)} height={38} size={42} />}
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center justify-between gap-3">
                            <span className="min-w-0 truncate text-base font-semibold">
                              {project.name}
                            </span>
                            <StatusBadge value={project.status} />
                          </span>
                          {health && (
                            <span className="mt-0.5 block truncate text-xs text-ink-2">
                              {health.total_tasks === 0
                                ? 'No tasks yet'
                                : `${health.completed_tasks} of ${health.total_tasks} done`}
                              {health.overdue_tasks > 0 && `, ${health.overdue_tasks} overdue`}
                              {health.blocked_tasks > 0 && `, ${health.blocked_tasks} blocked`}
                            </span>
                          )}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {data?.pagination && (
              <Pagination
                {...data.pagination}
                noun="Project"
                onChange={(offset) =>
                  url.set({ offset: offset ? String(offset) : '', project: '' })
                }
              />
            )}
          </Panel>

          {selected && orgId && (
            <div className="min-w-0 space-y-6">
              <Panel
                title={selected.name}
                actions={
                  <div className="flex flex-wrap gap-2">
                    <Link
                      href={`/tasks?project=${selected.id}`}
                      className={buttonClass('secondary', 'sm')}
                    >
                      Open tasks
                    </Link>
                    {canWrite && (
                      <>
                        <Button variant="secondary" size="sm" onClick={() => setDialog('edit')}>
                          Edit
                        </Button>
                        <ConfirmButton
                          title={`Delete ${selected.name}?`}
                          message="Only an empty project can be deleted. If it has tasks or milestones, archive it instead."
                          confirmLabel="Delete project"
                          pending={remove.isPending}
                          onConfirm={() => remove.mutate(selected.id)}
                        >
                          Delete
                        </ConfirmButton>
                      </>
                    )}
                  </div>
                }
              >
                <div className="group flex flex-wrap items-center gap-x-8 gap-y-4">
                  {healthOf(selected.id) && (
                    <IsoStack
                      parts={projectParts(healthOf(selected.id)!)}
                      height={92}
                      size={92}
                      className="mx-3"
                    />
                  )}
                  <div className="min-w-0 flex-1 basis-60">
                    {healthOf(selected.id) && (
                      <dl className="mb-4 grid grid-cols-3 gap-3">
                        {projectParts(healthOf(selected.id)!).map((part) => (
                          <div key={part.label}>
                            <dt className="flex items-center gap-1.5 text-xs text-ink-2">
                              <span
                                aria-hidden="true"
                                className="tile h-2.5 w-3 rounded-[2px]"
                                style={{ '--enamel': `var(${part.color})` } as React.CSSProperties}
                              />
                              {part.label}
                            </dt>
                            <dd className="text-xl font-semibold">{part.count}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                    <p className="max-w-prose whitespace-pre-wrap break-words text-ink-2">
                      {selected.description || 'No description'}
                    </p>
                  </div>
                </div>
                <p className="mt-3 text-xs text-ink-3">
                  Created {formatDate(selected.createdAt)}, last changed{' '}
                  {formatDate(selected.updatedAt)}
                </p>
              </Panel>
              <Milestones
                key={selected.id}
                orgId={orgId}
                projectId={selected.id}
                canWrite={canWrite}
              />
            </div>
          )}
        </div>
      )}

      {dialog && orgId && (
        <ProjectDialog
          orgId={orgId}
          project={dialog === 'edit' ? selected : undefined}
          onClose={() => setDialog(null)}
          onSaved={(project) => {
            setDialog(null);
            url.set({ project: project.id });
            void refreshProjects();
          }}
        />
      )}
    </div>
  );
}
