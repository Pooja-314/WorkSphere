'use client';

import React from 'react';
import Link from 'next/link';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, Trash2 } from 'lucide-react';
import { EmptyState, ErrorState, LoadingState } from '@/components/StateViews';
import { Button, cx, IconButton, PageHeader, Pagination, Panel, Select } from '@/components/ui';
import { NOTICE_ICONS } from '@/lib/noticeIcons';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage, formatDate, formatDateTime } from '@/lib/format';
import type { NotificationDto, PaginationMeta } from '@/lib/types';
import { toQuery, useUrlState } from '@/lib/useUrlState';

const PAGE_SIZE = 25;

export default function NotificationsPage() {
  const { activeOrganization } = useAuth();
  const orgId = activeOrganization?.id;
  const queryClient = useQueryClient();
  const url = useUrlState();
  const unreadOnly = url.get('show') === 'unread';

  const query = toQuery({
    limit: PAGE_SIZE,
    offset: url.offset || undefined,
    unreadOnly: unreadOnly ? 'true' : undefined,
  });
  const { data, isPending, error, refetch } = useQuery({
    queryKey: ['notifications', orgId, 'list', query],
    queryFn: () =>
      apiClient.get<{
        notifications: NotificationDto[];
        pagination?: PaginationMeta;
        unreadCount?: number;
      }>(`/organizations/${orgId}/notifications?${query}`),
    enabled: Boolean(orgId),
    placeholderData: keepPreviousData,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['notifications'] });

  const markRead = useMutation({
    mutationFn: (id: string) => apiClient.patch(`/organizations/${orgId}/notifications/${id}/read`),
    onSuccess: refresh,
  });
  const markAll = useMutation({
    mutationFn: () => apiClient.post(`/organizations/${orgId}/notifications/read-all`),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiClient.delete(`/organizations/${orgId}/notifications/${id}`),
    onSuccess: refresh,
  });

  const notifications = data?.notifications ?? [];
  const unreadCount = data?.unreadCount ?? notifications.filter((n) => !n.readAt).length;

  return (
    <div className="max-w-4xl space-y-6">
      <PageHeader
        title="Notifications"
        object="notifications"
        description={data && (unreadCount === 0 ? 'All read' : `${unreadCount} unread`)}
        actions={
          <>
            <Select
              aria-label="Show notifications"
              value={unreadOnly ? 'unread' : ''}
              onChange={(e) => url.set({ show: e.target.value })}
            >
              <option value="">All</option>
              <option value="unread">Unread only</option>
            </Select>
            <Button
              variant="secondary"
              disabled={unreadCount === 0}
              pending={markAll.isPending}
              onClick={() => markAll.mutate()}
            >
              Mark all read
            </Button>
          </>
        }
      />

      <Panel aria-label="Notification list" flush>
        {error ? (
          <div className="p-4">
            <ErrorState
              title="Notifications could not be loaded"
              message={errorMessage(error, 'Failed to load notifications')}
              onRetry={() => void refetch()}
            />
          </div>
        ) : isPending ? (
          <LoadingState label="Loading notifications..." />
        ) : notifications.length === 0 ? (
          <EmptyState
            title={unreadOnly ? 'Nothing unread' : 'No notifications yet'}
            description="You will hear about tasks assigned to you, comments and due dates."
          />
        ) : (
          <ul className="divide-y divide-line">
            {notifications.map((n, i) => {
              const Icon = NOTICE_ICONS[n.type] ?? Bell;
              const day = formatDate(n.createdAt);
              const newDay = i === 0 || formatDate(notifications[i - 1]!.createdAt) !== day;
              const taskId = typeof n.metadata?.taskId === 'string' ? n.metadata.taskId : null;
              return (
                <li key={n.id}>
                  {newDay && (
                    <p className="bg-sunken px-4 py-1.5 text-xs font-medium text-ink-2">{day}</p>
                  )}
                  <div
                    className={cx(
                      'flex items-start gap-3.5 py-3 pl-4 pr-2',
                      !n.readAt && 'bg-accent-soft/45',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cx(
                        'flex h-9 w-9 shrink-0 items-center justify-center rounded',
                        n.readAt ? 'well text-ink-3' : 'key text-accent',
                      )}
                    >
                      <Icon className="h-4 w-4" strokeWidth={1.75} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <h2 className={n.readAt ? 'text-ink-2' : 'font-semibold'}>
                        {!n.readAt && <span className="sr-only">Unread: </span>}
                        {n.title}
                      </h2>
                      <p className="break-words text-ink-2">{n.body}</p>
                      <p className="mt-0.5 text-xs text-ink-3">{formatDateTime(n.createdAt)}</p>
                      <div className="mt-1 flex gap-4">
                        {taskId && (
                          <Link
                            href={`/tasks?task=${taskId}`}
                            onClick={() => !n.readAt && markRead.mutate(n.id)}
                            className="rounded-sm py-1 font-medium text-info hover:underline"
                          >
                            Open task
                          </Link>
                        )}
                        {!n.readAt && (
                          <button
                            type="button"
                            disabled={markRead.isPending}
                            onClick={() => markRead.mutate(n.id)}
                            className="rounded-sm py-1 font-medium text-info hover:underline"
                          >
                            Mark read
                          </button>
                        )}
                      </div>
                    </div>
                    <IconButton
                      label={`Delete notification: ${n.title}`}
                      danger
                      disabled={remove.isPending}
                      onClick={() => remove.mutate(n.id)}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden={true} />
                    </IconButton>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {data?.pagination && (
          <Pagination {...data.pagination} onChange={url.setOffset} noun="Notification" />
        )}
      </Panel>
    </div>
  );
}
