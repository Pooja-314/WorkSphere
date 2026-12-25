'use client';

import React from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { AuditTable } from '@/components/AuditTable';
import { EmptyState, ErrorState, LoadingState } from '@/components/StateViews';
import { PageHeader, Pagination, Panel } from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage } from '@/lib/format';
import { canAccessPlatformAdmin } from '@/lib/rbac';
import type { AuditLogDto, PaginationMeta } from '@/lib/types';
import { useUrlState } from '@/lib/useUrlState';

const PAGE_SIZE = 25;

export default function PlatformAdminPage() {
  const { user } = useAuth();
  const isPlatformAdmin = canAccessPlatformAdmin(user?.isPlatformAdmin);
  const { offset, setOffset } = useUrlState();

  const { data, isPending, error, refetch } = useQuery({
    queryKey: ['platform-audit-logs', offset],
    queryFn: () =>
      apiClient.get<{ logs: AuditLogDto[]; pagination?: PaginationMeta }>(
        `/platform/audit-logs?limit=${PAGE_SIZE}&offset=${offset}`,
      ),
    enabled: isPlatformAdmin,
    placeholderData: keepPreviousData,
  });

  if (!isPlatformAdmin) {
    return (
      <ErrorState
        title="Access restricted"
        message="Only platform administrators can open this page."
      />
    );
  }

  const logs = data?.logs ?? [];
  return (
    <div className="space-y-6">
      <PageHeader
        title="Platform admin"
        object="platform"
        description="Sign-ins and account events across WorkSphere. Nothing from inside an organization is shown here."
      />
      <Panel aria-label="Platform audit log" flush>
        {error ? (
          <div className="p-4">
            <ErrorState
              title="The platform log could not be loaded"
              message={errorMessage(error, 'Failed to load platform audit logs')}
              onRetry={() => void refetch()}
            />
          </div>
        ) : isPending ? (
          <LoadingState label="Loading platform audit logs..." rows={6} />
        ) : logs.length === 0 ? (
          <EmptyState title="No entries yet" description="Sign-ins and new accounts appear here." />
        ) : (
          <AuditTable logs={logs} actorName={(id) => (id ? `User ${id.slice(0, 8)}` : 'System')} />
        )}
        {data?.pagination && <Pagination {...data.pagination} onChange={setOffset} noun="Entry" />}
      </Panel>
    </div>
  );
}
