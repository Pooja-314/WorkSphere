'use client';

import React from 'react';
import Link from 'next/link';
import {
  Activity,
  Bell,
  FolderKanban,
  GitBranch,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Moon,
  Plus,
  Shield,
  ShieldCheck,
  Sun,
  Users,
  Webhook,
} from 'lucide-react';
import {
  canAccessPlatformAdmin,
  canReadAuditLogs,
  canReadWebhooks,
  canReadWorkflows,
} from '@/lib/rbac';
import type { OrganizationRole, OrganizationSummary, SafeUser } from '@/lib/types';

export interface SidebarNavProps {
  user: SafeUser;
  organizations: OrganizationSummary[];
  activeOrganization: OrganizationSummary | null;
  activeRole: OrganizationRole | null;
  pathname: string;
  unreadCount?: number;
  theme?: 'dark' | 'light';
  onToggleTheme?: () => void;
  onSwitchOrganization: (orgId: string) => void;
  onLogout: () => void;
}

interface NavItem {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  visible: boolean;
  badge?: number | string;
}

export function SidebarNav({
  user,
  organizations,
  activeOrganization,
  activeRole,
  pathname,
  unreadCount = 0,
  theme = 'dark',
  onToggleTheme,
  onSwitchOrganization,
  onLogout,
}: SidebarNavProps) {
  const navItems: NavItem[] = [
    { href: '/dashboard', label: 'Dashboard', icon: LayoutDashboard, visible: true },
    { href: '/organization', label: 'Organization & Teams', icon: Users, visible: true },
    { href: '/projects', label: 'Projects', icon: FolderKanban, visible: true },
    { href: '/tasks', label: 'Tasks', icon: ListChecks, visible: true },
    {
      href: '/workflows',
      label: 'Workflows',
      icon: GitBranch,
      visible: canReadWorkflows(activeRole),
    },
    {
      href: '/webhooks',
      label: 'Webhooks',
      icon: Webhook,
      visible: canReadWebhooks(activeRole),
      badge: activeRole === 'AUDITOR' ? 'RO' : undefined,
    },
    {
      href: '/notifications',
      label: 'Notifications',
      icon: Bell,
      visible: true,
      badge: unreadCount > 0 ? unreadCount : undefined,
    },
    { href: '/analytics', label: 'Analytics', icon: Activity, visible: true },
    {
      href: '/audit',
      label: 'Audit Logs',
      icon: Shield,
      visible: canReadAuditLogs(activeRole),
    },
    {
      href: '/platform',
      label: 'Platform Admin',
      icon: ShieldCheck,
      visible: canAccessPlatformAdmin(user.isPlatformAdmin),
    },
  ];

  return (
    <aside
      aria-label="Primary navigation"
      className="flex h-full w-64 shrink-0 flex-col border-r border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
    >
      <div className="flex items-center justify-between border-b border-slate-200 px-4 py-4 dark:border-slate-800">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-600 font-bold text-white">
            W
          </div>
          <span className="text-base font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            WorkSphere
          </span>
        </div>
        {onToggleTheme && (
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
            className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            {theme === 'dark' ? (
              <Sun className="h-4 w-4" aria-hidden={true} />
            ) : (
              <Moon className="h-4 w-4" aria-hidden={true} />
            )}
          </button>
        )}
      </div>

      <div className="border-b border-slate-200 px-4 py-3 dark:border-slate-800">
        <label
          htmlFor="org-switcher"
          className="mb-1 block text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400"
        >
          Organization
        </label>
        <select
          id="org-switcher"
          value={activeOrganization?.id ?? ''}
          onChange={(e) => onSwitchOrganization(e.target.value)}
          disabled={organizations.length === 0}
          className="w-full rounded-md border border-slate-300 bg-slate-50 px-2.5 py-1.5 text-sm text-slate-900 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
        >
          {organizations.length === 0 ? (
            <option value="">No organizations</option>
          ) : (
            organizations.map((org) => (
              <option key={org.id} value={org.id}>
                {org.name}
              </option>
            ))
          )}
        </select>
        {organizations.length === 0 ? (
          <Link
            href="/organizations/new"
            data-testid="sidebar-create-org-cta"
            className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-md bg-brand-600 px-3 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2 dark:focus:ring-offset-slate-900"
          >
            <Plus className="h-4 w-4 shrink-0" aria-hidden={true} />
            Create Organization
          </Link>
        ) : (
          <Link
            href="/organizations/new"
            data-testid="sidebar-new-org-link"
            className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-brand-600 hover:text-brand-700 focus:outline-none focus:underline dark:text-brand-100 dark:hover:text-white"
          >
            <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden={true} />
            New organization
          </Link>
        )}
        {activeRole && (
          <div className="mt-2 flex items-center gap-2">
            <span
              data-testid="active-role-badge"
              className="inline-flex items-center rounded-full bg-brand-50 px-2.5 py-0.5 text-xs font-medium text-brand-700 dark:bg-brand-600/20 dark:text-brand-100"
            >
              {activeRole}
            </span>
            {user.isPlatformAdmin && (
              <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-200">
                PLATFORM ADMIN
              </span>
            )}
          </div>
        )}
      </div>

      <nav className="flex-1 space-y-1 overflow-y-auto px-3 py-4" aria-label="Workspace routes">
        {navItems
          .filter((item) => item.visible)
          .map((item) => {
            const Icon = item.icon;
            const isActive = pathname === item.href || pathname.startsWith(`${item.href}/`);
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={isActive ? 'page' : undefined}
                className={`flex items-center justify-between rounded-md px-3 py-2 text-sm font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-brand-500 ${
                  isActive
                    ? 'bg-brand-600 text-white'
                    : 'text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4 shrink-0" aria-hidden={true} />
                  {item.label}
                </span>
                {item.badge !== undefined && (
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                      isActive
                        ? 'bg-white/20 text-white'
                        : 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200'
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
              </Link>
            );
          })}
      </nav>

      <div className="border-t border-slate-200 p-4 dark:border-slate-800">
        <div className="mb-3 truncate">
          <p className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">
            {user.fullName}
          </p>
          <p className="truncate text-xs text-slate-500 dark:text-slate-400">{user.email}</p>
        </div>
        <button
          type="button"
          onClick={onLogout}
          className="flex w-full items-center justify-center gap-2 rounded-md border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          <LogOut className="h-4 w-4" aria-hidden={true} />
          Sign out
        </button>
      </div>
    </aside>
  );
}
