'use client';

import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { LoadingState, StatusBadge } from '@/components/StateViews';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import type { ProjectDto } from '@/lib/types';

export default function AnalyticsPage() {
  const { activeOrganization } = useAuth();
  const orgId = activeOrganization?.id;

  const { data: projectsRes, isLoading } = useQuery({
    queryKey: ['analytics-projects', orgId],
    queryFn: () =>
      apiClient.get<{ projects: ProjectDto[] }>(`/organizations/${orgId}/projects?limit=50`),
    enabled: Boolean(orgId),
  });

  const projects = projectsRes?.projects ?? [];
  const activeCount = projects.filter((p) => p.status === 'ACTIVE').length;
  const completedCount = projects.filter((p) => p.status === 'COMPLETED').length;
  const onHoldCount = projects.filter((p) => p.status === 'ON_HOLD').length;
  const completionRate =
    projects.length > 0 ? Math.round((completedCount / projects.length) * 100) : 0;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">
          Analytics &amp; Delivery Velocity
        </h1>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Project health, workload distribution, and cycle-time telemetry for{' '}
          {activeOrganization?.name}.
        </p>
      </div>

      {isLoading ? (
        <LoadingState label="Computing workspace analytics..." />
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
                Project Completion Rate
              </p>
              <p className="mt-2 text-3xl font-bold text-slate-900 dark:text-slate-100">
                {completionRate}%
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
                Active Initiatives
              </p>
              <p className="mt-2 text-3xl font-bold text-emerald-600 dark:text-emerald-400">
                {activeCount}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
                On Hold / At Risk
              </p>
              <p className="mt-2 text-3xl font-bold text-amber-600 dark:text-amber-400">
                {onHoldCount}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
                Total Portfolio
              </p>
              <p className="mt-2 text-3xl font-bold text-slate-900 dark:text-slate-100">
                {projects.length}
              </p>
            </div>
          </div>

          <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Project Health Breakdown
            </h2>
            {projects.length === 0 ? (
              <p className="mt-3 text-sm text-slate-500">
                Create projects to populate health and velocity metrics.
              </p>
            ) : (
              <div className="mt-4 space-y-3">
                {projects.map((project) => (
                  <div
                    key={project.id}
                    className="flex items-center justify-between rounded-lg border border-slate-200 px-4 py-3 dark:border-slate-800"
                  >
                    <div>
                      <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                        {project.name}
                      </p>
                      <p className="text-xs text-slate-500">
                        Updated {new Date(project.updatedAt).toLocaleDateString()}
                      </p>
                    </div>
                    <StatusBadge value={project.status} />
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
