'use client';

import React, { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Menu, X } from 'lucide-react';
import { SidebarNav } from '@/components/SidebarNav';
import { useTheme } from '@/components/AppProviders';
import { LoadingState } from '@/components/StateViews';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { useRealtimeEvents, type RealtimeConnectionStatus } from '@/lib/useRealtimeEvents';

const REALTIME_STATUS_CONFIG: Record<
  RealtimeConnectionStatus,
  { label: string; dotClass: string; badgeClass: string }
> = {
  connected: {
    label: 'Live',
    dotClass: 'bg-emerald-500',
    badgeClass:
      'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/70 dark:bg-emerald-950/50 dark:text-emerald-300',
  },
  reconnecting: {
    label: 'Reconnecting',
    dotClass: 'bg-amber-500 animate-pulse',
    badgeClass:
      'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-300',
  },
  offline: {
    label: 'Offline',
    dotClass: 'bg-slate-400 dark:bg-slate-500',
    badgeClass:
      'border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400',
  },
};

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const {
    user,
    organizations,
    activeOrganization,
    activeRole,
    isLoading,
    isAuthenticated,
    switchOrganization,
    logout,
  } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const pathname = usePathname();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const { connectionStatus } = useRealtimeEvents();
  const realtimeIndicator = REALTIME_STATUS_CONFIG[connectionStatus];

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      router.replace('/login');
    }
  }, [isAuthenticated, isLoading, router]);

  const { data: unreadData } = useQuery({
    queryKey: ['notifications', 'unread-count', activeOrganization?.id],
    queryFn: () =>
      apiClient.get<{ unreadCount: number }>(
        `/organizations/${activeOrganization!.id}/notifications/unread-count`,
      ),
    enabled: Boolean(isAuthenticated && activeOrganization?.id),
    refetchInterval: 60_000,
  });

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center p-6">
        <LoadingState label="Restoring your WorkSphere session..." />
      </div>
    );
  }

  if (!isAuthenticated || !user) {
    return null;
  }

  const handleSwitchOrganization = async (orgId: string) => {
    if (!orgId) return;
    await switchOrganization(orgId);
    await queryClient.invalidateQueries();
  };

  const handleLogout = async () => {
    await logout();
    queryClient.clear();
    router.replace('/login');
  };

  return (
    <div className="flex min-h-screen bg-slate-50 dark:bg-slate-950">
      {/* Desktop sidebar */}
      <div className="hidden lg:block">
        <SidebarNav
          user={user}
          organizations={organizations}
          activeOrganization={activeOrganization}
          activeRole={activeRole}
          pathname={pathname}
          unreadCount={unreadData?.unreadCount ?? 0}
          theme={theme}
          onToggleTheme={toggleTheme}
          onSwitchOrganization={handleSwitchOrganization}
          onLogout={handleLogout}
        />
      </div>

      {/* Mobile sidebar overlay */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-slate-950/60"
            aria-hidden="true"
            onClick={() => setMobileMenuOpen(false)}
          />
          <div className="relative z-50 flex h-full">
            <SidebarNav
              user={user}
              organizations={organizations}
              activeOrganization={activeOrganization}
              activeRole={activeRole}
              pathname={pathname}
              unreadCount={unreadData?.unreadCount ?? 0}
              theme={theme}
              onToggleTheme={toggleTheme}
              onSwitchOrganization={(id) => {
                void handleSwitchOrganization(id);
                setMobileMenuOpen(false);
              }}
              onLogout={handleLogout}
            />
            <button
              type="button"
              onClick={() => setMobileMenuOpen(false)}
              aria-label="Close navigation menu"
              className="m-2 h-9 w-9 rounded-md bg-slate-900/80 p-2 text-white"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>
      )}

      {/* Main content area */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900 lg:hidden">
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            aria-label="Open navigation menu"
            className="rounded-md p-2 text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <Menu className="h-5 w-5" />
          </button>
          <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            {activeOrganization?.name ?? 'WorkSphere'}
          </span>
          <span className="rounded-full bg-brand-50 px-2 py-0.5 text-xs font-medium text-brand-700 dark:bg-brand-600/20 dark:text-brand-100">
            {activeRole ?? 'USER'}
          </span>
        </header>

        <main id="main-content" className="flex-1 p-6 lg:p-8">
          <div className="mx-auto max-w-6xl">
            <div className="mb-4 flex justify-end">
              <span
                role="status"
                aria-live="polite"
                aria-label={`Realtime connection status: ${realtimeIndicator.label}`}
                data-testid="realtime-status"
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${realtimeIndicator.badgeClass}`}
              >
                <span
                  aria-hidden="true"
                  className={`h-2 w-2 rounded-full ${realtimeIndicator.dotClass}`}
                />
                {realtimeIndicator.label}
              </span>
            </div>
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}
