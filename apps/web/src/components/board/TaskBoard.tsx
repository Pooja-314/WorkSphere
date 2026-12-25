'use client';

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTheme } from '@/components/AppProviders';
import { useBoardScene } from '@/components/board/useBoardScene';
import { cx, STATUS_COLORS } from '@/components/ui';
import { describeDue, humanize } from '@/lib/format';
import type { TaskDto, TaskStatus } from '@/lib/types';

/** Left to right, the way work travels. */
export const LANE_ORDER: TaskStatus[] = ['TODO', 'IN_PROGRESS', 'BLOCKED', 'IN_REVIEW', 'DONE'];

const isOverdue = (task: TaskDto) =>
  Boolean(task.dueDate) &&
  task.status !== 'DONE' &&
  describeDue(task.dueDate!, false).tone === 'late';

const laneHref = (status: TaskStatus) => `/tasks?status=${status}`;

/**
 * The organization's tasks as tiles on the planning board, one tile per task. When a task
 * changes status, by anyone, its tile moves. `counts` are the true totals from the server.
 */
export function TaskBoard({
  tasks,
  counts,
  projectName,
}: {
  tasks: TaskDto[];
  counts: Partial<Record<TaskStatus, number>>;
  projectName: (id: string) => string | undefined;
}) {
  const router = useRouter();
  const { theme } = useTheme();
  const canvas = useRef<HTMLCanvasElement>(null);
  const captions = useRef<Array<HTMLLIElement | null>>([]);
  const [hovered, setHovered] = useState<{ id: string; x: number; y: number } | null>(null);
  const [drawn, setDrawn] = useState(false);

  const scene = useBoardScene(
    canvas,
    {
      view: { azimuth: -0.06, elevation: 0.9, margin: 0.985 },
      onHover: (id, x, y) => setHovered(id ? { id, x, y } : null),
      onPick: (id) => router.push(`/tasks?task=${id}`),
      onLayout: (lanes) =>
        lanes.forEach(({ x, y }, i) => {
          const caption = captions.current[i];
          if (caption) caption.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
        }),
    },
    768,
  );

  const tiles = useMemo(
    () =>
      tasks.map((task) => ({
        id: task.id,
        lane: LANE_ORDER.indexOf(task.status),
        overdue: isOverdue(task),
      })),
    [tasks],
  );

  // Before paint, so captions placed for the board never show without it
  useLayoutEffect(() => {
    if (!scene) {
      captions.current.forEach((caption) => caption?.style.removeProperty('transform'));
      setDrawn(false);
      return;
    }
    scene.setTiles(tiles);
    setDrawn(true);
  }, [scene, tiles]);
  useEffect(() => scene?.setTheme(theme), [scene, theme]);

  const task = hovered && tasks.find((t) => t.id === hovered.id);
  const shown = (status: TaskStatus) => tasks.filter((t) => t.status === status).length;
  const hidden = LANE_ORDER.reduce(
    (sum, status) => sum + Math.max(0, (counts[status] ?? 0) - shown(status)),
    0,
  );
  const pinned = tiles.some((tile) => tile.overdue);

  return (
    <figure className="min-w-0">
      <div className="relative md:-mt-8 md:h-[clamp(13rem,22.5vw,21rem)]">
        <canvas
          ref={canvas}
          aria-hidden="true"
          className={cx(
            'absolute inset-0 h-full w-full transition-opacity duration-500 max-md:hidden',
            drawn ? 'opacity-100' : 'pointer-events-none opacity-0',
          )}
        />
        <ul
          aria-label="Tasks by status"
          className={cx(
            drawn
              ? 'pointer-events-none absolute inset-0'
              : 'flex h-full flex-col justify-center gap-2',
          )}
        >
          {LANE_ORDER.map((status, lane) => (
            <li
              key={status}
              ref={(element) => {
                captions.current[lane] = element;
              }}
              className={cx(drawn && 'absolute left-0 top-0')}
            >
              <Link
                href={laneHref(status)}
                aria-label={`${humanize(status)} ${counts[status] ?? ''}`.trim()}
                onPointerEnter={() => scene?.highlight(lane)}
                onPointerLeave={() => scene?.highlight(null)}
                onFocus={() => scene?.highlight(lane)}
                onBlur={() => scene?.highlight(null)}
                className={cx(
                  'group rounded',
                  drawn
                    ? 'pointer-events-auto flex items-baseline gap-2 px-2 py-1 text-[#2b3130] dark:text-ink'
                    : 'grid grid-cols-[6.5rem_2rem_minmax(0,1fr)] items-center gap-2 py-0.5',
                )}
              >
                <span className="whitespace-nowrap font-medium group-hover:underline">
                  {humanize(status)}
                </span>
                <span className="text-base font-semibold">{counts[status] ?? '–'}</span>
                {!drawn && (
                  <span
                    aria-hidden="true"
                    className="well flex min-h-8 flex-wrap items-center gap-x-1 gap-y-1.5 p-1.5 pb-2"
                  >
                    {tasks
                      .filter((t) => t.status === status)
                      .slice(0, 40)
                      .map((t, i) => (
                        <span
                          key={t.id}
                          style={{ animationDelay: `${i * 25}ms` }}
                          className={cx(
                            'tile drop-in relative h-3.5 w-5 rounded-[3px]',
                            STATUS_COLORS[status],
                          )}
                        >
                          {isOverdue(t) && (
                            <span className="absolute -right-0.5 -top-1 h-2 w-2 rounded-full bg-ink ring-1 ring-surface" />
                          )}
                        </span>
                      ))}
                  </span>
                )}
              </Link>
            </li>
          ))}
        </ul>
        {task && hovered && (
          <div
            role="presentation"
            className="pointer-events-none absolute left-0 top-0 z-10 w-max max-w-64 rounded-lg bg-surface px-3 py-2 shadow-raised"
            style={{
              transform: `translate(${hovered.x}px, ${hovered.y}px) translate(-50%, calc(-100% - 14px))`,
            }}
          >
            <p className="line-clamp-2 font-semibold">{task.title}</p>
            <p className="mt-0.5 text-xs text-ink-2">{projectName(task.projectId)}</p>
            {task.dueDate && task.status !== 'DONE' && (
              <p
                className={cx(
                  'mt-0.5 text-xs',
                  isOverdue(task) ? 'font-medium text-bad' : 'text-ink-2',
                )}
              >
                {describeDue(task.dueDate, false).text}
              </p>
            )}
          </div>
        )}
      </div>
      <figcaption className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-ink-3 max-md:mt-3">
        <span>One tile is one task.</span>
        {pinned && (
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="h-2 w-2 rounded-full bg-ink" />
            Pinned tiles are overdue
          </span>
        )}
        {hidden > 0 && <span>{hidden} more not drawn. The numbers count every task.</span>}
      </figcaption>
    </figure>
  );
}
