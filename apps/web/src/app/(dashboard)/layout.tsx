'use client';

import React, { Suspense, useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Menu } from 'lucide-react';
import { useTheme } from '@/components/AppProviders';
import { SidebarNav } from '@/components/SidebarNav';
import { ErrorState, LoadingState } from '@/components/StateViews';
import { cx, Dialog, IconButton } from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage } from '@/lib/format';
import { toast } from '@/lib/toast';
import { useRealtimeEvents, type RealtimeConnectionStatus } from '@/lib/useRealtimeEvents';

const REALTIME_STATUS: Record<RealtimeConnectionStatus, { label: string; dot: string }> = {
  connected: { label: 'Live', dot: 'bg-done' },
  reconnecting: { label: 'Reconnecting', dot: 'bg-warn' },
  offline: { label: 'Offline', dot: 'bg-line-strong' },
};

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const {
    user,
    organizations,
    activeOrganization,
    activeRole,
    isLoading,
    isAuthenticated,
    sessionError,
    refreshSession,
    switchOrganization,
    logout,
  } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const pathname = usePathname();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [menuOpen, setMenuOpen] = useState(false);
  const { connectionStatus } = useRealtimeEvents();
  const realtime = REALTIME_STATUS[connectionStatus];

  useEffect(() => {
    if (!isLoading && !isAuthenticated && !sessionError) {
      const here = `${window.location.pathname}${window.location.search}`;
      router.replace(`/login?next=${encodeURIComponent(here)}`);
    }
  }, [isAuthenticated, isLoading, router, sessionError]);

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
      <main id="main-content" className="mx-auto max-w-md pt-24">
        <LoadingState label="Restoring your WorkSphere session..." />
      </main>
    );
  }

  if (sessionError && !user) {
    return (
      <main id="main-content" className="mx-auto max-w-xl px-4 pt-24">
        <ErrorState
          title="WorkSphere is not responding"
          message={sessionError}
          onRetry={() => void refreshSession()}
        />
      </main>
    );
  }

  if (!isAuthenticated || !user) {
    return null;
  }

  const handleSwitchOrganization = async (orgId: string) => {
    if (!orgId) return;
    try {
      await switchOrganization(orgId);
      await queryClient.invalidateQueries();
      // Filters in the address bar point at the previous organization's projects and people
      router.replace(pathname);
    } catch (error) {
      toast.error(errorMessage(error, 'Could not switch organization.'));
    }
  };

  const handleLogout = async () => {
    try {
      await logout();
    } catch (error) {
      toast.error(errorMessage(error, 'Could not reach the server to sign out.'));
    }
    queryClient.clear();
    router.replace('/login');
  };

  const sidebar = (
    <SidebarNav
      user={user}
      organizations={organizations}
      activeOrganization={activeOrganization}
      activeRole={activeRole}
      pathname={pathname}
      unreadCount={unreadData?.unreadCount ?? 0}
      theme={theme}
      onToggleTheme={toggleTheme}
      onSwitchOrganization={(id) => void handleSwitchOrganization(id)}
      onLogout={() => void handleLogout()}
      onNavigate={() => setMenuOpen(false)}
    />
  );

  return (
    <div className="flex min-h-screen">
      <div className="sticky top-0 hidden h-dvh w-60 shrink-0 shadow-[inset_-1px_0_0_rgb(var(--shade)/0.12),1px_0_0_rgb(255_255_255/calc(var(--glint)*0.7))] lg:block">
        {sidebar}
      </div>

      {menuOpen && (
        <Dialog label="Navigation menu" shape="left" onClose={() => setMenuOpen(false)}>
          {sidebar}
        </Dialog>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="midnight sticky top-0 z-10 flex h-12 items-center gap-2 bg-canvas px-2 shadow-[0_1px_0_rgb(var(--shade)/0.12)] lg:hidden">
          <IconButton label="Open navigation menu" onClick={() => setMenuOpen(true)}>
            <Menu className="h-5 w-5" aria-hidden={true} />
          </IconButton>
          <span className="truncate font-semibold">{activeOrganization?.name ?? 'WorkSphere'}</span>
        </header>

        <main id="main-content" className="w-full max-w-[1440px] flex-1 px-4 py-6 lg:px-9 lg:py-8">
          {/* Keyed so nothing typed or selected in one organization carries into another */}
          <Suspense fallback={<LoadingState label="Loading page..." />}>
            <React.Fragment key={activeOrganization?.id}>
              <div key={pathname} className="page-in">
                {children}
              </div>
            </React.Fragment>
          </Suspense>
        </main>

        <footer className="px-4 pb-4 text-xs text-ink-3 lg:px-8">
          <span
            role="status"
            aria-live="polite"
            aria-label={`Realtime connection status: ${realtime.label}`}
            data-testid="realtime-status"
            className="inline-flex items-center gap-2"
          >
            <span aria-hidden="true" className={cx('h-2 w-2 rounded-full', realtime.dot)} />
            {realtime.label}
          </span>
        </footer>
      </div>
    </div>
  );
}
