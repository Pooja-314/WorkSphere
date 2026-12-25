'use client';

import React, { useEffect, useRef, useState } from 'react';
import { DueDate } from '@/components/TaskRow';
import { LANE_ORDER } from '@/components/board/TaskBoard';
import { PersonToken } from '@/components/PersonToken';
import { StatusBadge } from '@/components/StateViews';
import { cx, STATUS_COLORS } from '@/components/ui';
import { humanize } from '@/lib/format';
import { motionAllowed } from '@/lib/motion';
import type { TaskDto, TaskStatus } from '@/lib/types';

interface Drag {
  task: TaskDto;
  startX: number;
  startY: number;
  element: HTMLElement;
  ghost: HTMLElement | null;
  lastX: number;
  lean: number;
}

/**
 * Tasks in lanes. A card is dragged with the pointer, or moved with the arrow keys while it has
 * focus. Both call `onMove`, which goes through the same request as the status field.
 */
export function LaneBoard({
  tasks,
  canMove,
  projectName,
  personName,
  moving,
  onOpen,
  onMove,
}: {
  tasks: TaskDto[];
  canMove: boolean;
  projectName: (id: string) => string | undefined;
  personName: (id: string) => string;
  /** The move being saved. Its card is already shown where it is going. */
  moving: { id: string; status: TaskStatus } | null;
  onOpen: (id: string) => void;
  onMove: (task: TaskDto, status: TaskStatus) => void;
}) {
  const drag = useRef<Drag | null>(null);
  const [over, setOver] = useState<TaskStatus | null>(null);
  const [held, setHeld] = useState<string | null>(null);
  const justDragged = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const refocus = useRef<string | null>(null);
  const statusOf = (task: TaskDto) => (task.id === moving?.id ? moving.status : task.status);

  // A card moved with the keyboard changes lane, and the focus goes with it
  useEffect(() => {
    if (!refocus.current) return;
    list.current?.querySelector<HTMLElement>(`[data-card="${refocus.current}"]`)?.focus();
    if (!moving) refocus.current = null;
  }, [moving, tasks]);

  const laneAt = (x: number, y: number) =>
    (document
      .elementsFromPoint(x, y)
      .map((element) => element.closest<HTMLElement>('[data-lane]')?.dataset.lane)
      .find(Boolean) as TaskStatus | undefined) ?? null;

  const finish = (drop: TaskStatus | null) => {
    const current = drag.current;
    drag.current = null;
    setOver(null);
    setHeld(null);
    current?.ghost?.remove();
    justDragged.current = Boolean(current?.ghost);
    if (current?.ghost && drop && drop !== current.task.status) {
      onMove(current.task, drop);
    }
  };

  const pick = (event: React.PointerEvent<HTMLElement>, task: TaskDto) => {
    // Touch scrolls the lanes; the status field in the open task does the same job there
    justDragged.current = false;
    if (!canMove || moving || event.button !== 0 || event.pointerType === 'touch') return;
    drag.current = {
      task,
      startX: event.clientX,
      startY: event.clientY,
      element: event.currentTarget,
      ghost: null,
      lastX: event.clientX,
      lean: 0,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const carry = (event: React.PointerEvent) => {
    const current = drag.current;
    if (!current) return;
    const dx = event.clientX - current.startX;
    const dy = event.clientY - current.startY;
    if (!current.ghost) {
      if (Math.hypot(dx, dy) < 5) return;
      const box = current.element.getBoundingClientRect();
      const ghost = current.element.cloneNode(true) as HTMLElement;
      ghost.setAttribute('aria-hidden', 'true');
      ghost.className = cx(ghost.className, 'pointer-events-none');
      Object.assign(ghost.style, {
        position: 'fixed',
        zIndex: '50',
        left: `${box.left}px`,
        top: `${box.top}px`,
        width: `${box.width}px`,
        boxShadow: 'var(--raised)',
        transition: 'none',
      });
      document.body.append(ghost);
      current.ghost = ghost;
      setHeld(current.task.id);
    }
    // Hangs back from the hand, like something with weight
    const speed = event.clientX - current.lastX;
    current.lastX = event.clientX;
    current.lean = motionAllowed()
      ? current.lean * 0.82 + Math.max(-9, Math.min(9, speed * 0.9)) * 0.18
      : 0;
    current.ghost.style.transform = `translate(${dx}px, ${dy - 6}px) rotate(${current.lean}deg) scale(1.02)`;
    setOver(laneAt(event.clientX, event.clientY));
  };

  const nudge = (event: React.KeyboardEvent, task: TaskDto) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step || !canMove || moving) return;
    const next = LANE_ORDER[LANE_ORDER.indexOf(task.status) + step];
    if (!next) return;
    event.preventDefault();
    refocus.current = task.id;
    onMove(task, next);
  };

  return (
    <div ref={list} className="overflow-x-auto pb-2">
      <p id="lane-help" className="sr-only">
        {canMove
          ? 'Press Enter to open a task. Left and right arrows move it to the next status.'
          : 'Press Enter to open a task.'}
      </p>
      <ul className="grid min-w-[58rem] grid-cols-5 gap-3 p-3" aria-label="Tasks in lanes">
        {LANE_ORDER.map((status) => {
          const cards = tasks.filter((task) => statusOf(task) === status);
          return (
            <li
              key={status}
              data-lane={status}
              className={cx(
                'well min-h-64 p-2 transition-colors duration-150',
                over === status && held && '!bg-accent-soft',
              )}
            >
              <h2 className="flex items-center gap-2 px-1.5 pb-2 pt-1 text-sm font-semibold">
                <span
                  aria-hidden="true"
                  className={cx('tile h-3 w-4 rounded-[3px]', STATUS_COLORS[status])}
                />
                {humanize(status)}
                <span className="ml-auto font-medium text-ink-2">{cards.length}</span>
              </h2>
              <ul className="space-y-2.5">
                {cards.map((task) => (
                  <li key={task.id}>
                    <button
                      type="button"
                      data-card={task.id}
                      aria-describedby="lane-help"
                      onPointerDown={(e) => pick(e, task)}
                      onPointerMove={carry}
                      onPointerUp={(e) => finish(laneAt(e.clientX, e.clientY))}
                      onPointerCancel={() => finish(null)}
                      onKeyDown={(e) => nudge(e, task)}
                      onClick={() => {
                        if (!justDragged.current) onOpen(task.id);
                        justDragged.current = false;
                      }}
                      className={cx(
                        'key relative block w-full select-none rounded p-3 text-left',
                        canMove && 'cursor-grab active:cursor-grabbing',
                        held === task.id && 'opacity-35',
                      )}
                    >
                      <span className="line-clamp-3 font-medium leading-snug">{task.title}</span>
                      <span className="mt-1 block truncate text-xs text-ink-3">
                        {projectName(task.projectId)}
                      </span>
                      <span className="mt-2.5 flex items-center justify-between gap-2 text-xs">
                        <StatusBadge value={task.priority} />
                        <DueDate task={task} />
                      </span>
                      {task.assigneeId && (
                        <span className="mt-2.5 flex items-center gap-2 text-xs text-ink-2">
                          <PersonToken small name={personName(task.assigneeId)} />
                          <span className="truncate">{personName(task.assigneeId)}</span>
                        </span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
