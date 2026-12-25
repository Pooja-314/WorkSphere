import { humanize } from './format';
import type { WorkflowRuleDto } from './types';

const TRIGGER_TEXT: Record<WorkflowRuleDto['triggerType'], string> = {
  TASK_CREATED: 'When a task is created',
  TASK_STATUS_CHANGED: 'When a task changes status',
  TASK_OVERDUE: 'When a task becomes overdue',
};

const FIELD_TEXT: Record<string, string> = {
  status: 'status',
  newStatus: 'the new status',
  previousStatus: 'the old status',
  priority: 'priority',
  projectId: 'project',
  assigneeId: 'assignee',
};

interface Names {
  person: (userId: string) => string;
  project: (projectId: string) => string;
}

function describeCondition(raw: unknown, names: Names): string {
  const { field, operator, value } = raw as { field: string; operator: string; value?: unknown };
  const show = (v: unknown): string =>
    field === 'projectId'
      ? names.project(String(v))
      : field === 'assigneeId'
        ? names.person(String(v))
        : humanize(String(v));
  const subject = FIELD_TEXT[field] ?? field;
  if (operator === 'is_null') return `${subject} is empty`;
  if (operator === 'is_not_null') return `${subject} is set`;
  if (Array.isArray(value)) return `${subject} is ${value.map(show).join(' or ')}`;
  return `${subject} is ${operator === 'neq' ? 'not ' : ''}${show(value)}`;
}

/** One plain sentence for a stored rule, including rules created through the API. */
export function describeRule(
  rule: Pick<WorkflowRuleDto, 'triggerType' | 'conditions' | 'actionType' | 'actionConfig'>,
  names: Names,
): string {
  const rules = Array.isArray(rule.conditions?.rules) ? rule.conditions.rules : [];
  const joiner = rule.conditions?.match === 'ANY' ? ' or ' : ' and ';
  const conditions = rules.map((item) => describeCondition(item, names)).join(joiner);
  const config = rule.actionConfig ?? {};

  let action: string;
  if (rule.actionType === 'ASSIGN_USER') {
    action = `assign it to ${names.person(String(config.assigneeId))}`;
    if (config.updateStatus) action += ` and move it to ${humanize(String(config.updateStatus))}`;
  } else if (rule.actionType === 'SEND_NOTIFICATION') {
    const to = config.recipientUserId
      ? names.person(String(config.recipientUserId))
      : 'whoever has it';
    action = `tell ${to}: “${String(config.title ?? '')}”`;
  } else {
    action = `call ${String(config.targetUrl ?? 'a web address')}`;
  }
  return `${TRIGGER_TEXT[rule.triggerType]}${conditions ? ` and ${conditions}` : ''}, ${action}`;
}
