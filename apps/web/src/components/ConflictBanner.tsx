'use client';

import React from 'react';
import { Button } from '@/components/ui';

export interface ConflictBannerProps {
  taskTitle?: string;
  expectedVersion?: number;
  message?: string;
  requestId?: string | null;
  onReload: () => void;
  onDismiss: () => void;
}

export function ConflictBanner({
  taskTitle,
  expectedVersion,
  message,
  requestId,
  onReload,
  onDismiss,
}: ConflictBannerProps) {
  return (
    <div
      role="alert"
      data-testid="concurrency-conflict-banner"
      className="flex flex-col gap-3 rounded-lg border border-warn/40 bg-warn-soft p-4 text-warn sm:flex-row sm:items-center sm:justify-between"
    >
      <div>
        <h3 className="font-semibold">Someone else changed this task first</h3>
        <p className="mt-0.5">
          Your change{taskTitle ? ` to “${taskTitle}”` : ''} was not saved. Reload to see the latest
          version, then try again.
        </p>
        <p className="mt-1 text-xs">
          409 OPTIMISTIC_CONCURRENCY_CONFLICT
          {expectedVersion !== undefined && ` · your copy was v${expectedVersion}`}
          {message && ` · ${message}`}
          {requestId && ` · Request ID: ${requestId}`}
        </p>
      </div>
      <div className="flex shrink-0 gap-2">
        <Button variant="secondary" size="sm" onClick={onReload}>
          Reload latest
        </Button>
        <Button variant="quiet" size="sm" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}
