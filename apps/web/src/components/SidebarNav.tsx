'use client';

import React, { useLayoutEffect, useRef } from 'react';
import Link from 'next/link';
import {
  BarChart3,
  Bell,
  Building2,
  FolderKanban,
  GitBranch,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Moon,
  Plus,
  ScrollText,
  ShieldCheck,
  Sun,
  Webhook,
  type LucideIcon,
} from 'lucide-react';
import { Logo } from '@/components/Logo';
import { PersonToken } from '@/components/PersonToken';
import { buttonClass, cx, IconButton, Select } from '@/components/ui';
import { humanize } from '@/lib/format';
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
  onNavigate?: () => void;
}

interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  visible?: boolean;
  note?: string;
}

export function SidebarNav({
  user,
  organizations,
  activeOrganization,
  activeRole,
  pathname,
  unreadCount = 0,
  theme = 'light',
  onToggleTheme,
  onSwitchOrganization,
  onLogout,
  onNavigate,
}: SidebarNavProps) {
  const groups: Array<{ label: string; items: NavItem[] }> = [
    {
      label: 'Work',
      items: [
        { href: '/dashboard', label: 'Dashboard', icon: LayoutDashboard },
        { href: '/tasks', label: 'Tasks', icon: ListChecks },
        { href: '/projects', label: 'Projects', icon: FolderKanban },
        { href: '/analytics', label: 'Analytics', icon: BarChart3 },
        {
          href: '/notifications',
          label: 'Notifications',
          icon: Bell,
          note: unreadCount > 0 ? String(unreadCount) : undefined,
        },
      ],
    },
    {
      label: 'Automation',
      items: [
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
          note: activeRole === 'AUDITOR' ? 'Read only' : undefined,
        },
      ],
    },
    {
      label: 'Admin',
      items: [
        { href: '/organization', label: 'People and teams', icon: Building2 },
        {
          href: '/audit',
          label: 'Audit log',
          icon: ScrollText,
          visible: canReadAuditLogs(activeRole),
        },
        {
          href: '/platform',
          label: 'Platform admin',
          icon: ShieldCheck,
          visible: canAccessPlatformAdmin(user.isPlatformAdmin),
        },
      ],
    },
  ];

  // One key marks the page you are on. It slides to the next page instead of blinking there.
  const navRef = useRef<HTMLElement>(null);
  const keyRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const active = navRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    const key = keyRef.current;
    if (!key) return;
    key.style.opacity = active ? '1' : '0';
    if (active) key.style.top = `${active.offsetTop}px`;
  });

  return (
    <aside
      aria-label="Primary navigation"
      className="midnight flex h-full w-full flex-col bg-canvas"
    >
      <div className="px-5 pb-3 pt-5">
        <Link href="/dashboard" onClick={onNavigate} aria-label="WorkSphere home">
          <Logo />
        </Link>
      </div>

      <div className="px-3 pb-3">
        <label htmlFor="org-switcher" className="mb-1 block px-2 text-xs text-ink-3">
          Organization
        </label>
        <Select
          id="org-switcher"
          value={activeOrganization?.id ?? ''}
          onChange={(e) => onSwitchOrganization(e.target.value)}
          disabled={organizations.length === 0}
          className="w-full font-medium"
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
        </Select>
        {organizations.length === 0 ? (
          <Link
            href="/organizations/new"
            data-testid="sidebar-create-org-cta"
            onClick={onNavigate}
            className={cx(buttonClass(), 'mt-2 w-full')}
          >
            <Plus className="h-4 w-4" aria-hidden={true} />
            Create organization
          </Link>
        ) : (
          <div className="mt-1 flex items-center justify-between gap-2 px-2 text-xs">
            <span data-testid="active-role-badge" className="text-ink-2">
              {activeRole ? humanize(activeRole) : ''}
            </span>
            <Link
              href="/organizations/new"
              data-testid="sidebar-new-org-link"
              onClick={onNavigate}
              className="rounded-sm py-1 text-info hover:underline"
            >
              New organization
            </Link>
          </div>
        )}
      </div>

      <nav
        ref={navRef}
        className="relative flex-1 overflow-y-auto px-3 py-2"
        aria-label="Workspace routes"
      >
        <span
          ref={keyRef}
          aria-hidden="true"
          className="key pointer-events-none absolute left-3 right-3 h-9 rounded opacity-0"
          style={{ transition: 'top 280ms var(--settle)' }}
        />
        {groups.map((group) => {
          const items = group.items.filter((item) => item.visible !== false);
          if (items.length === 0) return null;
          return (
            <div key={group.label} className="mb-5">
              <p className="mb-1 px-2 text-xs text-ink-3">{group.label}</p>
              <ul className="space-y-0.5">
                {items.map((item) => {
                  const Icon = item.icon;
                  const isActive = pathname === item.href || pathname.startsWith(`${item.href}/`);
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        onClick={onNavigate}
                        aria-current={isActive ? 'page' : undefined}
                        className={cx(
                          'relative flex h-9 items-center gap-2.5 rounded px-2.5 transition-colors',
                          isActive
                            ? 'font-semibold text-ink'
                            : 'text-ink-2 hover:text-ink active:translate-y-px',
                        )}
                      >
                        <Icon
                          className={cx('h-4 w-4 shrink-0', isActive && 'text-accent')}
                          strokeWidth={1.75}
                          aria-hidden={true}
                        />
                        <span className="flex-1 truncate">{item.label}</span>
                        {item.note && (
                          <span
                            className={cx(
                              'text-xs font-semibold',
                              item.note === 'Read only'
                                ? 'text-ink-3'
                                : 'min-w-5 rounded-full bg-accent px-1.5 text-center text-accent-on',
                            )}
                          >
                            {item.note}
                          </span>
                        )}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </nav>

      <div className="flex items-center gap-1 border-t border-line p-3">
        <Link
          href="/profile"
          onClick={onNavigate}
          aria-current={pathname === '/profile' ? 'page' : undefined}
          data-tip="Your profile"
          className="min-w-0 flex-1 rounded px-1 py-1 hover:bg-line/60"
        >
          <span className="flex items-center gap-2.5">
            <PersonToken name={user.fullName} />
            <span className="min-w-0">
              <span className="block truncate font-medium text-ink">{user.fullName}</span>
              <span className="block truncate text-xs text-ink-3">{user.email}</span>
            </span>
          </span>
        </Link>
        {onToggleTheme && (
          <IconButton
            label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
            onClick={onToggleTheme}
          >
            {theme === 'dark' ? (
              <Sun className="h-4 w-4" aria-hidden={true} />
            ) : (
              <Moon className="h-4 w-4" aria-hidden={true} />
            )}
          </IconButton>
        )}
        <IconButton label="Sign out" onClick={onLogout}>
          <LogOut className="h-4 w-4" aria-hidden={true} />
        </IconButton>
      </div>
    </aside>
  );
}
