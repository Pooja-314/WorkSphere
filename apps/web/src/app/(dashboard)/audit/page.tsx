'use client';

import React from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { AuditTable } from '@/components/AuditTable';
import { EmptyState, ErrorState, LoadingState } from '@/components/StateViews';
import { Button, PageHeader, Pagination, Panel, Select } from '@/components/ui';
import { apiClient } from '@/lib/apiClient';
import { useAuth } from '@/lib/authContext';
import { errorMessage, humanize } from '@/lib/format';
import { useMembers } from '@/lib/queries';
import { canReadAuditLogs } from '@/lib/rbac';
import type { AuditLogDto, PaginationMeta } from '@/lib/types';
import { toQuery, useUrlState } from '@/lib/useUrlState';

const PAGE_SIZE = 25;
const RESOURCE_TYPES = [
  'organization',
  'membership',
  'invitation',
  'team',
  'project',
  'milestone',
  'task',
  'workflow_rule',
  'webhook_endpoint',
];

export default function AuditLogsPage() {
  const { activeOrganization, activeRole } = useAuth();
  const orgId = activeOrganization?.id;
  const canRead = canReadAuditLogs(activeRole);
  const { members, nameOf } = useMembers(canRead ? orgId : null);
  const url = useUrlState();

  const query = toQuery({
    limit: PAGE_SIZE,
    offset: url.offset || undefined,
    resourceType: url.get('type'),
    actorId: url.get('who'),
  });
  const { data, isPending, error, refetch } = useQuery({
    queryKey: ['audit-logs', orgId, query],
    queryFn: () =>
      apiClient.get<{ logs: AuditLogDto[]; pagination?: PaginationMeta }>(
        `/organizations/${orgId}/audit-logs?${query}`,
      ),
    enabled: Boolean(orgId && canRead),
    placeholderData: keepPreviousData,
  });

  if (!canRead) {
    return (
      <ErrorState title="Access restricted" message="Owners and auditors can see the audit log." />
    );
  }

  const logs = data?.logs ?? [];
  const isFiltered = Boolean(url.get('type') || url.get('who'));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Audit log"
        object="audit"
        description="Changes to people, projects and settings. Entries cannot be edited or deleted."
      />
      <Panel aria-label="Audit log" flush>
        <div className="flex flex-wrap gap-2 border-b border-line p-3">
          <Select
            aria-label="Filter by type"
            value={url.get('type')}
            onChange={(e) => url.set({ type: e.target.value })}
          >
            <option value="">Everything</option>
            {RESOURCE_TYPES.map((type) => (
              <option key={type} value={type}>
                {humanize(type)}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Filter by person"
            value={url.get('who')}
            onChange={(e) => url.set({ who: e.target.value })}
          >
            <option value="">Anyone</option>
            {members.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.fullName}
              </option>
            ))}
          </Select>
        </div>
        {error ? (
          <div className="p-4">
            <ErrorState
              title="The audit log could not be loaded"
              message={errorMessage(error, 'Failed to load audit logs')}
              onRetry={() => void refetch()}
            />
          </div>
        ) : isPending ? (
          <LoadingState label="Loading audit logs..." rows={6} />
        ) : logs.length === 0 ? (
          <EmptyState
            title={isFiltered ? 'No entries match' : 'No entries yet'}
            description="Changes made in this organization are recorded here."
            action={
              isFiltered && (
                <Button variant="secondary" onClick={() => url.set({ type: '', who: '' })}>
                  Clear filters
                </Button>
              )
            }
          />
        ) : (
          <AuditTable logs={logs} actorName={nameOf} />
        )}
        {data?.pagination && (
          <Pagination {...data.pagination} onChange={url.setOffset} noun="Entry" />
        )}
      </Panel>
    </div>
  );
}
