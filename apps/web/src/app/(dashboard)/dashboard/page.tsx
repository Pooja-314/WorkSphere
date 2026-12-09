'use client';

import React from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  ArrowRight,
  Bell,
  FolderKanban,
  GitBranch,
  ListChecks,
  Plus,
  Shield,
  Webhook,
} from 'lucide-react';
import { EmptyState, LoadingState } from '@/components/StateViews';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { canReadAuditLogs, canReadWebhooks, canReadWorkflows } from '@/lib/rbac';
import type { ProjectDto, WorkflowRuleDto } from '@/lib/types';

export default function DashboardPage() {
  const { user, activeOrganization, activeRole, organizations } = useAuth();
  const orgId = activeOrganization?.id;

  const { data: projectsRes, isLoading: projectsLoading } = useQuery({
    queryKey: ['projects', orgId],
    queryFn: () =>
      apiClient.get<{ projects: ProjectDto[]; pagination?: { total: number } }>(
        `/organizations/${orgId}/projects?limit=10`,
      ),
    enabled: Boolean(orgId),
  });

  const { data: workflowsRes } = useQuery({
    queryKey: ['workflows', orgId],
    queryFn: () =>
      apiClient.get<{ workflows: WorkflowRuleDto[]; pagination?: { total: number } }>(
        `/organizations/${orgId}/workflows?limit=10`,
      ),
    enabled: Boolean(orgId && canReadWorkflows(activeRole)),
  });

  const { data: unreadRes } = useQuery({
    queryKey: ['notifications', 'unread-count', orgId],
    queryFn: () =>
      apiClient.get<{ unreadCount: number }>(`/organizations/${orgId}/notifications/unread-count`),
    enabled: Boolean(orgId),
  });

  if (!activeOrganization) {
    return (
      <EmptyState
        title="No active organization"
        description="You do not belong to any organization yet. Create your first workspace to start managing projects, tasks, and workflows."
        action={
          <Link
            href="/organizations/new"
            data-testid="dashboard-create-org-cta"
            className="inline-flex items-center gap-2 rounded-md bg-brand-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2 dark:focus:ring-offset-slate-900"
          >
            <Plus className="h-4 w-4" aria-hidden={true} />
            Create Organization
          </Link>
        }
      />
    );
  }

  const projectCount = projectsRes?.pagination?.total ?? projectsRes?.projects?.length ?? 0;
  const workflowCount = workflowsRes?.pagination?.total ?? workflowsRes?.workflows?.length ?? 0;
  const unreadCount = unreadRes?.unreadCount ?? 0;

  const quickLinks = [
    {
      href: '/projects',
      title: 'Projects & Milestones',
      description: 'Manage active initiatives and delivery milestones.',
      icon: FolderKanban,
      visible: true,
    },
    {
      href: '/tasks',
      title: 'Task Board',
      description: 'Filter tasks, update statuses with optimistic concurrency.',
      icon: ListChecks,
      visible: true,
    },
    {
      href: '/workflows',
      title: 'Workflow Automation',
      description: 'Configure event-driven triggers and inspect execution runs.',
      icon: GitBranch,
      visible: canReadWorkflows(activeRole),
    },
    {
      href: '/webhooks',
      title: 'Outbound Webhooks',
      description: 'Manage HMAC-signed webhook endpoints and replay deliveries.',
      icon: Webhook,
      visible: canReadWebhooks(activeRole),
    },
    {
      href: '/analytics',
      title: 'Analytics & Velocity',
      description: 'Track project health, team workload, and cycle times.',
      icon: Activity,
      visible: true,
    },
    {
      href: '/audit',
      title: 'Audit Logs',
      description: 'Inspect immutable tenant security and activity events.',
      icon: Shield,
      visible: canReadAuditLogs(activeRole),
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            Welcome back, {user?.fullName}
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Active workspace: <span className="font-medium">{activeOrganization.name}</span> (
            {organizations.length} {organizations.length === 1 ? 'organization' : 'organizations'})
          </p>
        </div>
        <span className="inline-flex w-fit items-center rounded-full bg-brand-50 px-3 py-1 text-xs font-semibold text-brand-700 dark:bg-brand-600/20 dark:text-brand-100">
          Role: {activeRole}
        </span>
      </div>

      {projectsLoading ? (
        <LoadingState label="Loading workspace overview..." />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Active Projects
            </p>
            <p className="mt-2 text-3xl font-bold text-slate-900 dark:text-slate-100">
              {projectCount}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Unread Notifications
            </p>
            <p className="mt-2 flex items-center gap-2 text-3xl font-bold text-slate-900 dark:text-slate-100">
              {unreadCount}
              <Bell className="h-5 w-5 text-brand-500" aria-hidden={true} />
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Automation Rules
            </p>
            <p className="mt-2 text-3xl font-bold text-slate-900 dark:text-slate-100">
              {canReadWorkflows(activeRole) ? workflowCount : '—'}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Tenant Isolation
            </p>
            <p className="mt-2 text-lg font-semibold text-emerald-600 dark:text-emerald-400">
              FORCE RLS Active
            </p>
          </div>
        </div>
      )}

      <div>
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
          Quick Navigation
        </h2>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {quickLinks
            .filter((item) => item.visible)
            .map((item) => {
              const Icon = item.icon;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className="group flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 transition-colors hover:border-brand-500 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-brand-500"
                >
                  <div>
                    <div className="flex items-center justify-between">
                      <Icon
                        className="h-5 w-5 text-brand-600 dark:text-brand-100"
                        aria-hidden={true}
                      />
                      <ArrowRight
                        className="h-4 w-4 text-slate-400 transition-transform group-hover:translate-x-0.5 group-hover:text-brand-500"
                        aria-hidden={true}
                      />
                    </div>
                    <h3 className="mt-3 text-base font-semibold text-slate-900 dark:text-slate-100">
                      {item.title}
                    </h3>
                    <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
                      {item.description}
                    </p>
                  </div>
                </Link>
              );
            })}
        </div>
      </div>
    </div>
  );
}
