import type { TaskStatus } from './types';

export const TASK_STATUSES: readonly TaskStatus[] = [
  'TODO',
  'IN_PROGRESS',
  'IN_REVIEW',
  'DONE',
  'BLOCKED',
] as const;

const TASK_STATUS_SET = new Set<string>(TASK_STATUSES);

export type TaskStatusFilter = 'ALL' | TaskStatus;

export function parseTaskStatusFilter(raw: string | null | undefined): TaskStatusFilter {
  if (raw && TASK_STATUS_SET.has(raw)) {
    return raw as TaskStatus;
  }
  return 'ALL';
}

export function getTaskStatusStorageKey(orgId: string): string {
  return `worksphere:tasks:statusFilter:${orgId}`;
}

export function readSavedStatusFilter(orgId: string | undefined): TaskStatusFilter {
  if (typeof window === 'undefined' || !orgId) {
    return 'ALL';
  }
  try {
    return parseTaskStatusFilter(window.sessionStorage.getItem(getTaskStatusStorageKey(orgId)));
  } catch {
    return 'ALL';
  }
}

export function writeSavedStatusFilter(
  orgId: string | undefined,
  status: TaskStatusFilter,
): void {
  if (typeof window === 'undefined' || !orgId) {
    return;
  }
  try {
    const key = getTaskStatusStorageKey(orgId);
    if (status === 'ALL') {
      window.sessionStorage.removeItem(key);
    } else {
      window.sessionStorage.setItem(key, status);
    }
  } catch {
    // Ignore storage quota or private-mode access errors
  }
}
