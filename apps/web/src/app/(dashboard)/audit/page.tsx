'use client';

import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { EmptyState, ErrorState, LoadingState } from '@/components/StateViews';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { canReadAuditLogs } from '@/lib/rbac';
import type { AuditLogDto } from '@/lib/types';

export default function AuditLogsPage() {
  const { activeOrganization, activeRole } = useAuth();
  const orgId = activeOrganization?.id;
  const canRead = canReadAuditLogs(activeRole);

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['audit-logs', orgId],
    queryFn: () =>
      apiClient.get<{ logs: AuditLogDto[] }>(`/organizations/${orgId}/audit-logs?limit=50`),
    enabled: Boolean(orgId && canRead),
  });

  if (!canRead) {
    return (
      <ErrorState
        title="Access Restricted"
        message="Organization audit logs are restricted to OWNER and AUDITOR roles."
      />
    );
  }

  const logs = data?.logs ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">
          Organization Audit Logs
        </h1>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Immutable security and mutation trail scoped to {activeOrganization?.name}.
        </p>
      </div>

      {isLoading ? (
        <LoadingState label="Loading audit logs..." />
      ) : error ? (
        <ErrorState
          message={error instanceof Error ? error.message : 'Failed to load audit logs'}
          onRetry={() => void refetch()}
        />
      ) : logs.length === 0 ? (
        <EmptyState
          title="No audit entries yet"
          description="Actions performed within this organization will appear here."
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
                  Correlation ID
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
                  <td className="px-4 py-3 font-mono text-slate-500">{log.correlationId ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
