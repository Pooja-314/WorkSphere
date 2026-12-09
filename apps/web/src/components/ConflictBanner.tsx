'use client';

import React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';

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
      className="flex flex-col gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-950 dark:border-amber-700 dark:bg-amber-950/50 dark:text-amber-100 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex items-start gap-3">
        <AlertTriangle
          className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400"
          aria-hidden={true}
        />
        <div>
          <h3 className="text-sm font-semibold">
            Stale Edit Conflict (409 OPTIMISTIC_CONCURRENCY_CONFLICT)
          </h3>
          <p className="mt-1 text-sm opacity-90">
            {message ??
              `Task${taskTitle ? ` "${taskTitle}"` : ''} was modified by another user${
                expectedVersion !== undefined
                  ? ` (your version v${expectedVersion} is outdated)`
                  : ''
              }. Reload the latest version before applying your changes.`}
          </p>
          {requestId && <p className="mt-1 text-xs opacity-75">Request ID: {requestId}</p>}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={onReload}
          className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-500"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden={true} />
          Reload latest
        </button>
        <button
          type="button"
          onClick={onDismiss}
          className="rounded-md border border-amber-400 px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100 focus:outline-none focus:ring-2 focus:ring-amber-500 dark:border-amber-700 dark:text-amber-200 dark:hover:bg-amber-900/50"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}
