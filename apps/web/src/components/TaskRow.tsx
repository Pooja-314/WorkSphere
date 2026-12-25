import React from 'react';
import Link from 'next/link';
import { StatusBadge } from '@/components/StateViews';
import { cx } from '@/components/ui';
import { describeDue, formatDate } from '@/lib/format';
import type { TaskDto } from '@/lib/types';

const DUE_TONES = {
  late: 'font-medium text-bad',
  soon: 'font-medium text-warn',
  normal: 'text-ink-2',
};

export function DueDate({ task }: { task: TaskDto }) {
  if (!task.dueDate) {
    return <span className="text-ink-3">No date</span>;
  }
  const due = describeDue(task.dueDate, task.status === 'DONE');
  return (
    <time
      dateTime={task.dueDate}
      title={formatDate(task.dueDate)}
      className={cx('whitespace-nowrap', DUE_TONES[due.tone])}
    >
      {due.text}
    </time>
  );
}

/** Compact task line for the dashboard. Opens the task on the Tasks page. */
export function TaskRow({
  task,
  projectName,
  showStatus = true,
}: {
  task: TaskDto;
  projectName?: string;
  showStatus?: boolean;
}) {
  return (
    <li>
      <Link
        href={`/tasks?task=${task.id}`}
        className="flex items-center gap-4 px-4 py-2.5 hover:bg-sunken/60"
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{task.title}</span>
          {projectName && <span className="block truncate text-xs text-ink-3">{projectName}</span>}
        </span>
        {showStatus && (
          <span className="max-sm:hidden">
            <StatusBadge value={task.status} />
          </span>
        )}
        <span className="w-24 text-right">
          <DueDate task={task} />
        </span>
      </Link>
    </li>
  );
}
