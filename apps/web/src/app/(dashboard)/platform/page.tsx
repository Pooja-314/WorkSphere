'use client';

import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { ShieldCheck } from 'lucide-react';
import { EmptyState, ErrorState, LoadingState } from '@/components/StateViews';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { canAccessPlatformAdmin } from '@/lib/rbac';
import type { AuditLogDto } from '@/lib/types';

export default function PlatformAdminPage() {
  const { user } = useAuth();
  const isPlatformAdmin = canAccessPlatformAdmin(user?.isPlatformAdmin);

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['platform-audit-logs'],
    queryFn: () => apiClient.get<{ logs: AuditLogDto[] }>('/platform/audit-logs?limit=50'),
    enabled: isPlatformAdmin,
  });

  if (!isPlatformAdmin) {
    return (
      <ErrorState
        title="Platform Administrator Access Required"
        message="This console is strictly guarded for verified Platform Administrators."
      />
    );
  }

  const logs = data?.logs ?? [];

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <ShieldCheck className="h-7 w-7 text-amber-500" aria-hidden={true} />
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">
            Platform Administrator Console
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Global platform-level security audit stream (isolated from tenant-scoped data).
          </p>
        </div>
      </div>

      {isLoading ? (
        <LoadingState label="Loading platform audit logs..." />
      ) : error ? (
        <ErrorState
          message={error instanceof Error ? error.message : 'Failed to load platform audit logs'}
          onRetry={() => void refetch()}
        />
      ) : logs.length === 0 ? (
        <EmptyState
          title="No platform audit logs"
          description="Global administrative and authentication events will appear here."
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <table className="min-w-full divide-y divide-slate-200 text-xs dark:divide-slate-800">
            <thead className="bg-slate-50 dark:bg-slate-800/60">
              <tr>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-semibold text-slate-600 dark:text-slate-300"
                >
                  Timestamp
                </th>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-semibold text-slate-600 dark:text-slate-300"
                >
                  Action
                </th>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-semibold text-slate-600 dark:text-slate-300"
                >
                  Resource
                </th>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-semibold text-slate-600 dark:text-slate-300"
                >
                  IP Address
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {logs.map((log) => (
                <tr key={log.id}>
                  <td className="whitespace-nowrap px-4 py-3 text-slate-500">
                    {new Date(log.createdAt).toLocaleString()}
                  </td>
                  <td className="px-4 py-3 font-mono font-medium text-slate-900 dark:text-slate-100">
                    {log.action}
                  </td>
                  <td className="px-4 py-3 text-slate-600 dark:text-slate-300">
                    {log.resourceType}
                  </td>
                  <td className="px-4 py-3 font-mono text-slate-500">{log.ipAddress ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
