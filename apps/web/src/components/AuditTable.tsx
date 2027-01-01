'use client';

import React from 'react';
import { PersonToken } from '@/components/PersonToken';
import { DataTable, Td, Th } from '@/components/ui';
import { formatDateTime, humanize } from '@/lib/format';
import type { AuditLogDto } from '@/lib/types';

function detailText(metadata: Record<string, unknown> | null): string {
  return Object.entries(metadata ?? {})
    .filter(([, value]) => value !== null && value !== '')
    .map(([key, value]) => {
      const name = humanize(key.replace(/([A-Z])/g, '_$1'));
      return `${name}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`;
    })
    .join('\n');
}

export function AuditTable({
  logs,
  actorName,
}: {
  logs: AuditLogDto[];
  actorName: (id: string | null) => string;
}) {
  return (
    <DataTable
      label="Audit entries"
      head={
        <>
          <Th>Action</Th>
          <Th className="max-sm:hidden">Who</Th>
          <Th>When</Th>
        </>
      }
    >
      {logs.map((log) => (
        <tr key={log.id} className="align-top">
          <Td className="w-full align-top">
            <details>
              <summary className="cursor-pointer rounded-sm font-medium">
                {humanize(log.action)}
              </summary>
              <dl className="mt-2 space-y-1 text-xs text-ink-2">
                {detailText(log.metadata) && (
                  <div className="whitespace-pre-wrap break-all">{detailText(log.metadata)}</div>
                )}
                <div className="break-all">
                  {humanize(log.resourceType)} {log.resourceId}
                </div>
                <div className="break-all">Request: {log.correlationId ?? 'not recorded'}</div>
                <div>IP address: {log.ipAddress ?? 'not recorded'}</div>
              </dl>
            </details>
            <span className="text-xs text-ink-3 sm:hidden">{actorName(log.actorId)}</span>
          </Td>
          <Td className="max-w-56 align-top max-sm:hidden">
            <span className="flex items-center gap-2">
              <PersonToken small name={actorName(log.actorId)} />
              <span className="truncate">{actorName(log.actorId)}</span>
            </span>
          </Td>
          <Td className="whitespace-nowrap align-top text-ink-2">
            {formatDateTime(log.createdAt)}
          </Td>
        </tr>
      ))}
    </DataTable>
  );
}
