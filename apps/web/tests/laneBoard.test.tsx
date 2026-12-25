import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LaneBoard } from '@/components/board/LaneBoard';
import { TaskBoard } from '@/components/board/TaskBoard';
import { projectParts } from '@/lib/projectParts';
import type { TaskDto, TaskStatus } from '@/lib/types';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const task = (id: string, status: TaskStatus): TaskDto =>
  ({
    id,
    title: `Task ${id}`,
    status,
    priority: 'HIGH',
    projectId: 'p',
    assigneeId: null,
    dueDate: null,
    version: 1,
  }) as TaskDto;

function renderLanes(props: Partial<React.ComponentProps<typeof LaneBoard>> = {}) {
  const onMove = vi.fn();
  const onOpen = vi.fn();
  render(
    <LaneBoard
      tasks={[task('a', 'TODO'), task('b', 'DONE')]}
      canMove
      moving={null}
      projectName={() => 'Launch'}
      personName={() => 'Bob'}
      onMove={onMove}
      onOpen={onOpen}
      {...props}
    />,
  );
  return { onMove, onOpen };
}

describe('Lane board', () => {
  it('moves the focused card one lane with an arrow key, and not past the end', async () => {
    const { onMove } = renderLanes();
    screen.getByRole('button', { name: /Task a/ }).focus();
    await userEvent.keyboard('{ArrowLeft}');
    expect(onMove).not.toHaveBeenCalled();
    await userEvent.keyboard('{ArrowRight}');
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'IN_PROGRESS');
  });

  it('opens a card, and lets nobody without permission move one', async () => {
    const { onMove, onOpen } = renderLanes({ canMove: false });
    const card = screen.getByRole('button', { name: /Task a/ });
    card.focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(onMove).not.toHaveBeenCalled();
    await userEvent.click(card);
    expect(onOpen).toHaveBeenCalledWith('a');
  });

  it('shows a card where it is going while the move is saved', () => {
    renderLanes({ moving: { id: 'a', status: 'BLOCKED' } });
    const lane = screen.getByRole('heading', { name: /Blocked/ }).closest('li')!;
    expect(within(lane).getByText('Task a')).toBeInTheDocument();
  });
});

describe('Planning board without 3D', () => {
  it('still says how many tasks are in each status, and when some are not drawn', () => {
    render(
      <TaskBoard
        tasks={[task('a', 'TODO')]}
        counts={{ TODO: 140, IN_PROGRESS: 0, BLOCKED: 0, IN_REVIEW: 0, DONE: 0 }}
        projectName={() => 'Launch'}
      />,
    );
    expect(screen.getByRole('link', { name: 'To do 140' })).toHaveAttribute(
      'href',
      '/tasks?status=TODO',
    );
    expect(screen.getByText(/139 more not drawn/)).toBeInTheDocument();
  });
});

describe('Project stack', () => {
  it('adds up to the project total', () => {
    const parts = projectParts({ total_tasks: 7, completed_tasks: 1, blocked_tasks: 1 });
    expect(parts.map((p) => p.count)).toEqual([1, 5, 1]);
  });
});
