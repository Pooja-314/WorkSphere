'use client';

import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCheck } from 'lucide-react';
import { EmptyState, ErrorState, LoadingState } from '@/components/StateViews';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import type { NotificationDto } from '@/lib/types';

export default function NotificationsPage() {
  const { activeOrganization } = useAuth();
  const orgId = activeOrganization?.id;
  const queryClient = useQueryClient();

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['notifications', orgId],
    queryFn: () =>
      apiClient.get<{ notifications: NotificationDto[] }>(
        `/organizations/${orgId}/notifications?limit=50`,
      ),
    enabled: Boolean(orgId),
  });

  const markReadMutation = useMutation({
    mutationFn: (id: string) => apiClient.patch(`/organizations/${orgId}/notifications/${id}/read`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['notifications'] });
    },
  });

  const markAllMutation = useMutation({
    mutationFn: () => apiClient.post(`/organizations/${orgId}/notifications/read-all`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['notifications'] });
    },
  });

  const notifications = data?.notifications ?? [];
  const unreadCount = notifications.filter((n) => !n.readAt).length;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">Notifications</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            {unreadCount} unread {unreadCount === 1 ? 'notification' : 'notifications'} in{' '}
            {activeOrganization?.name}
          </p>
        </div>
        {unreadCount > 0 && (
          <button
            type="button"
            onClick={() => markAllMutation.mutate()}
            disabled={markAllMutation.isPending}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <CheckCheck className="h-4 w-4" aria-hidden={true} />
            Mark all read
          </button>
        )}
      </div>

      {isLoading ? (
        <LoadingState label="Loading notifications..." />
      ) : error ? (
        <ErrorState
          message={error instanceof Error ? error.message : 'Failed to load notifications'}
          onRetry={() => void refetch()}
        />
      ) : notifications.length === 0 ? (
        <EmptyState
          title="All caught up"
          description="You have no notifications for this organization."
        />
      ) : (
        <ul className="space-y-3">
          {notifications.map((n) => (
            <li
              key={n.id}
              className={`flex items-start justify-between gap-4 rounded-xl border p-4 ${
                n.readAt
                  ? 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'
                  : 'border-brand-300 bg-brand-50/50 dark:border-brand-700/60 dark:bg-brand-600/10'
              }`}
            >
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {n.title}
                </h2>
                <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">{n.body}</p>
                <p className="mt-1.5 text-xs text-slate-400">
                  {new Date(n.createdAt).toLocaleString()}
                </p>
              </div>
              {!n.readAt && (
                <button
                  type="button"
                  onClick={() => markReadMutation.mutate(n.id)}
                  className="shrink-0 rounded-md bg-brand-600 px-3 py-1 text-xs font-semibold text-white hover:bg-brand-700"
                >
                  Mark read
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
