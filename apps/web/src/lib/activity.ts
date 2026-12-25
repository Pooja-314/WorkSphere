import { formatDate, humanize } from './format';

export interface TaskActivityDto {
  id: string;
  organizationId: string;
  taskId: string;
  actorId: string;
  action: string;
  oldValues: Record<string, unknown> | null;
  newValues: Record<string, unknown> | null;
  taskVersion: number;
  requestId: string;
  createdAt: string;
}

const FIELD_NAMES: Record<string, string> = {
  title: 'the title',
  description: 'the description',
  milestoneId: 'the milestone',
  parentTaskId: 'the parent task',
};

const FIXED: Record<string, string> = {
  TASK_CREATED: 'created the task',
  COMMENT_CREATED: 'added a comment',
  COMMENT_ADDED: 'added a comment',
  COMMENT_UPDATED: 'edited a comment',
  COMMENT_DELETED: 'deleted a comment',
  ATTACHMENT_UPLOADED: 'attached a file',
  ATTACHMENT_ADDED: 'attached a file',
  ATTACHMENT_DELETED: 'removed a file',
};

/** Turns a stored change into a sentence that follows the person's name. */
export function describeActivity(
  activity: Pick<TaskActivityDto, 'action' | 'oldValues' | 'newValues'>,
  nameOf: (userId: string) => string,
): string {
  const { action, oldValues, newValues } = activity;
  if (FIXED[action]) {
    return FIXED[action];
  }
  const before = oldValues ?? {};
  const changes: string[] = [];
  for (const [field, value] of Object.entries(newValues ?? {})) {
    if (value === before[field]) continue;
    if (field === 'status') {
      const from = typeof before.status === 'string' ? ` from ${humanize(before.status)}` : '';
      changes.push(`moved it${from} to ${humanize(String(value))}`);
    } else if (field === 'priority') {
      changes.push(`set the priority to ${humanize(String(value))}`);
    } else if (field === 'assigneeId') {
      changes.push(value ? `assigned it to ${nameOf(String(value))}` : 'removed the assignee');
    } else if (field === 'dueDate') {
      changes.push(
        value ? `set the due date to ${formatDate(String(value))}` : 'removed the due date',
      );
    } else if (FIELD_NAMES[field]) {
      changes.push(`changed ${FIELD_NAMES[field]}`);
    }
  }
  const byRule = action === 'WORKFLOW_ACTION_APPLIED' ? ' (by a workflow rule)' : '';
  return (changes.join(' and ') || humanize(action).toLowerCase()) + byRule;
}
