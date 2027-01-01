import { describe, expect, it } from 'vitest';
import { describeActivity } from '@/lib/activity';
import { describeDue, fromDateInput, humanize, toDateInput } from '@/lib/format';
import { describeRule } from '@/lib/workflowText';

describe('Due dates', () => {
  const now = new Date(2026, 11, 24, 15, 0);
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour).toISOString();

  it.each([
    [at(24, 23), 'Today', 'soon'],
    [at(25, 9), 'Tomorrow', 'soon'],
    [at(27, 9), 'In 3 days', 'normal'],
    [at(23, 23), '1 day late', 'late'],
    [at(20, 9), '4 days late', 'late'],
    [at(24, 9), 'Overdue today', 'late'],
  ])('%s reads as %s', (iso, text, tone) => {
    expect(describeDue(iso, false, now)).toEqual({ text, tone });
  });

  it('never calls a finished task late', () => {
    expect(describeDue(at(1, 9), true, now).tone).toBe('normal');
  });

  it('keeps the chosen calendar day through a save', () => {
    expect(toDateInput(fromDateInput('2026-12-31'))).toBe('2026-12-31');
    expect(fromDateInput('')).toBeNull();
  });
});

describe('Plain wording', () => {
  const names = { person: () => 'Bob', project: () => 'Launch' };

  it('turns stored values into words', () => {
    expect(humanize('IN_PROGRESS')).toBe('In progress');
    expect(humanize('task.status_changed')).toBe('Task status changed');
  });

  it('describes a rule in one sentence', () => {
    expect(
      describeRule(
        {
          triggerType: 'TASK_STATUS_CHANGED',
          conditions: {
            match: 'ALL',
            rules: [
              { field: 'newStatus', operator: 'eq', value: 'BLOCKED' },
              { field: 'projectId', operator: 'eq', value: 'p-1' },
            ],
          },
          actionType: 'ASSIGN_USER',
          actionConfig: { assigneeId: 'u-1' },
        },
        names,
      ),
    ).toBe(
      'When a task changes status and the new status is Blocked and project is Launch, assign it to Bob',
    );
  });

  it('describes a change by what changed', () => {
    expect(
      describeActivity(
        {
          action: 'WORKFLOW_ACTION_APPLIED',
          oldValues: { assigneeId: null, status: 'TODO' },
          newValues: { assigneeId: 'u-1', status: 'TODO', workflowRuleId: 'r-1' },
        },
        names.person,
      ),
    ).toBe('assigned it to Bob (by a workflow rule)');
  });
});
