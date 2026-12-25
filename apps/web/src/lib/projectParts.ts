import type { StackPart } from '@/components/IsoStack';

/** A project's tasks as the slabs of its stack, finished work at the bottom. */
export function projectParts(health: {
  total_tasks: number;
  completed_tasks: number;
  blocked_tasks: number;
}): StackPart[] {
  return [
    { label: 'Done', count: health.completed_tasks, color: '--done' },
    {
      label: 'Open',
      count: Math.max(0, health.total_tasks - health.completed_tasks - health.blocked_tasks),
      color: '--todo',
    },
    { label: 'Blocked', count: health.blocked_tasks, color: '--blocked' },
  ];
}
