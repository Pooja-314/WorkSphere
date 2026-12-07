'use client';

import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2, X } from 'lucide-react';
import { z } from 'zod';
import { EmptyState, ErrorState, LoadingState, StatusBadge } from '@/components/StateViews';
import { apiClient, ApiError } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { canWriteProjects } from '@/lib/rbac';
import type { MilestoneDto, ProjectDto } from '@/lib/types';

const createProjectSchema = z.object({
  name: z.string().trim().min(2, 'Project name must be at least 2 characters').max(150),
  description: z.string().trim().max(2000).optional(),
});

const createMilestoneSchema = z.object({
  title: z.string().trim().min(2, 'Milestone title must be at least 2 characters').max(150),
  description: z.string().trim().max(2000).optional(),
});

export default function ProjectsPage() {
  const { activeOrganization, activeRole } = useAuth();
  const orgId = activeOrganization?.id;
  const queryClient = useQueryClient();

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const [milestoneTitle, setMilestoneTitle] = useState('');
  const [milestoneDescription, setMilestoneDescription] = useState('');
  const [milestoneError, setMilestoneError] = useState<string | null>(null);

  const canCreate = canWriteProjects(activeRole);

  const {
    data: projectsRes,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['projects', orgId],
    queryFn: () =>
      apiClient.get<{ projects: ProjectDto[] }>(`/organizations/${orgId}/projects?limit=50`),
    enabled: Boolean(orgId),
  });

  const projects = projectsRes?.projects ?? [];
  const effectiveProjectId = selectedProjectId ?? projects[0]?.id ?? null;

  const { data: milestonesRes, isLoading: milestonesLoading } = useQuery({
    queryKey: ['milestones', orgId, effectiveProjectId],
    queryFn: () =>
      apiClient.get<{ milestones: MilestoneDto[] }>(
        `/organizations/${orgId}/projects/${effectiveProjectId}/milestones?limit=25`,
      ),
    enabled: Boolean(orgId && effectiveProjectId),
  });

  const createMutation = useMutation({
    mutationFn: (payload: { name: string; description?: string }) =>
      apiClient.post<{ project: ProjectDto }>(`/organizations/${orgId}/projects`, payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['projects', orgId] });
      setName('');
      setDescription('');
      setFormError(null);
      setModalOpen(false);
    },
    onError: (err) => {
      setFormError(err instanceof ApiError ? err.message : 'Failed to create project');
    },
  });

  const createMilestoneMutation = useMutation({
    mutationFn: (payload: { title: string; description?: string }) =>
      apiClient.post<{ milestone: MilestoneDto }>(
        `/organizations/${orgId}/projects/${effectiveProjectId}/milestones`,
        payload,
      ),
    onSuccess: async () => {
      setMilestoneTitle('');
      setMilestoneDescription('');
      setMilestoneError(null);
      await queryClient.invalidateQueries({ queryKey: ['milestones', orgId, effectiveProjectId] });
    },
    onError: (err) => {
      setMilestoneError(err instanceof ApiError ? err.message : 'Failed to create milestone');
    },
  });

  const deleteMilestoneMutation = useMutation({
    mutationFn: (milestoneId: string) =>
      apiClient.delete<{ message: string }>(
        `/organizations/${orgId}/projects/${effectiveProjectId}/milestones/${milestoneId}`,
      ),
    onSuccess: async () => {
      setMilestoneError(null);
      await queryClient.invalidateQueries({ queryKey: ['milestones', orgId, effectiveProjectId] });
    },
    onError: (err) => {
      setMilestoneError(err instanceof ApiError ? err.message : 'Failed to delete milestone');
    },
  });

  const handleCreate = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const parsed = createProjectSchema.safeParse({
      name,
      description: description.trim() ? description : undefined,
    });
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? 'Invalid project details');
      return;
    }
    setFormError(null);
    createMutation.mutate(parsed.data);
  };

  const handleCreateMilestone = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!effectiveProjectId) {
      return;
    }
    const parsed = createMilestoneSchema.safeParse({
      title: milestoneTitle,
      description: milestoneDescription.trim() ? milestoneDescription : undefined,
    });
    if (!parsed.success) {
      setMilestoneError(parsed.error.issues[0]?.message ?? 'Invalid milestone details');
      return;
    }
    setMilestoneError(null);
    createMilestoneMutation.mutate(parsed.data);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">Projects</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Tenant-scoped projects and delivery milestones.
          </p>
        </div>
        {canCreate && (
          <button
            type="button"
            onClick={() => setModalOpen(true)}
            className="inline-flex items-center gap-2 rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-500"
          >
            <Plus className="h-4 w-4" aria-hidden={true} />
            New Project
          </button>
        )}
      </div>

      {isLoading ? (
        <LoadingState label="Loading projects..." />
      ) : error ? (
        <ErrorState
          message={error instanceof Error ? error.message : 'Failed to load projects'}
          onRetry={() => void refetch()}
        />
      ) : projects.length === 0 ? (
        <EmptyState
          title="No projects yet"
          description="Create your first project to start organizing milestones and tasks."
        />
      ) : (
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="space-y-3 lg:col-span-2">
            {projects.map((project) => {
              const isSelected = project.id === effectiveProjectId;
              return (
                <button
                  key={project.id}
                  type="button"
                  onClick={() => setSelectedProjectId(project.id)}
                  className={`w-full rounded-xl border p-4 text-left transition-colors focus:outline-none focus:ring-2 focus:ring-brand-500 ${
                    isSelected
                      ? 'border-brand-500 bg-brand-50/40 dark:bg-brand-600/10'
                      : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                      {project.name}
                    </h2>
                    <StatusBadge value={project.status} />
                  </div>
                  {project.description && (
                    <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
                      {project.description}
                    </p>
                  )}
                </button>
              );
            })}
          </div>

          <section
            aria-label="Project milestones"
            className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
          >
            <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Milestones
            </h2>

            {canCreate && effectiveProjectId && (
              <form onSubmit={handleCreateMilestone} className="mt-4 space-y-2">
                {milestoneError && (
                  <div
                    role="alert"
                    className="rounded-md bg-red-50 p-2.5 text-xs text-red-700 dark:bg-red-950/60 dark:text-red-200"
                  >
                    {milestoneError}
                  </div>
                )}
                <input
                  type="text"
                  aria-label="Milestone title"
                  value={milestoneTitle}
                  onChange={(e) => setMilestoneTitle(e.target.value)}
                  placeholder="New milestone title..."
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <input
                  type="text"
                  aria-label="Milestone description"
                  value={milestoneDescription}
                  onChange={(e) => setMilestoneDescription(e.target.value)}
                  placeholder="Optional description..."
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <button
                  type="submit"
                  disabled={createMilestoneMutation.isPending}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:opacity-60"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden={true} />
                  {createMilestoneMutation.isPending ? 'Adding...' : 'Add Milestone'}
                </button>
              </form>
            )}

            {milestonesLoading ? (
              <p className="mt-4 text-sm text-slate-500">Loading milestones...</p>
            ) : (milestonesRes?.milestones?.length ?? 0) === 0 ? (
              <p className="mt-4 text-sm text-slate-500 dark:text-slate-400">
                No milestones for the selected project.
              </p>
            ) : (
              <ul className="mt-4 space-y-3">
                {milestonesRes!.milestones.map((m) => (
                  <li
                    key={m.id}
                    className="rounded-lg border border-slate-200 p-3 dark:border-slate-800"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-slate-900 dark:text-slate-100">
                        {m.title}
                      </span>
                      <div className="flex items-center gap-2">
                        <StatusBadge value={m.status} />
                        {canCreate && (
                          <button
                            type="button"
                            aria-label={`Delete milestone ${m.title}`}
                            disabled={deleteMilestoneMutation.isPending}
                            onClick={() => deleteMilestoneMutation.mutate(m.id)}
                            className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600 focus:outline-none focus:ring-2 focus:ring-red-500 disabled:opacity-50 dark:hover:bg-red-950/40 dark:hover:text-red-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden={true} />
                          </button>
                        )}
                      </div>
                    </div>
                    {m.description && (
                      <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                        {m.description}
                      </p>
                    )}
                    {m.dueDate && (
                      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        Due {new Date(m.dueDate).toLocaleDateString()}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      {modalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-project-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-slate-900">
            <div className="mb-4 flex items-center justify-between">
              <h2
                id="create-project-title"
                className="text-lg font-semibold text-slate-900 dark:text-slate-100"
              >
                Create Project
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                aria-label="Close modal"
                className="rounded-md p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleCreate} className="space-y-4">
              {formError && (
                <div
                  role="alert"
                  className="rounded-md bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/60 dark:text-red-200"
                >
                  {formError}
                </div>
              )}
              <div>
                <label
                  htmlFor="project-name"
                  className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-200"
                >
                  Project Name
                </label>
                <input
                  id="project-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Q3 Platform Modernization"
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>
              <div>
                <label
                  htmlFor="project-description"
                  className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-200"
                >
                  Description
                </label>
                <textarea
                  id="project-description"
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Optional scope and goals..."
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded-md border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700 dark:border-slate-700 dark:text-slate-200"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={createMutation.isPending}
                  className="rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
                >
                  {createMutation.isPending ? 'Creating...' : 'Create Project'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
