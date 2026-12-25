import React from 'react';
import { LANE_ORDER } from '@/components/board/TaskBoard';
import { cx, Tile } from '@/components/ui';
import { humanize } from '@/lib/format';
import { STATUS_TONES } from '@/lib/status';
import type { TaskStatus } from '@/lib/types';

/** The board's five lanes with this task's tile in one of them. It slides when the status changes. */
export function StatusTrack({ status }: { status: TaskStatus }) {
  const lane = LANE_ORDER.indexOf(status);
  return (
    <div aria-hidden="true">
      <div className="well relative grid h-9 grid-cols-5">
        {LANE_ORDER.map((name, i) => (
          <span
            key={name}
            className={cx(i > 0 && 'shadow-[inset_1px_0_0_rgb(var(--line-strong)/0.4)]')}
          />
        ))}
        <Tile
          tone={STATUS_TONES[status]}
          className="absolute inset-y-1.5 left-1.5 mb-0.5 rounded-[4px] transition-[transform,background-color] duration-500"
          style={{
            width: 'calc(20% - 12px)',
            transform: `translateX(calc(${lane} * (100% + 12px)))`,
            transitionTimingFunction: 'var(--settle)',
          }}
        />
      </div>
      <div className="mt-1.5 grid grid-cols-5 text-center text-xs">
        {LANE_ORDER.map((name) => (
          <span key={name} className={cx(name === status ? 'font-semibold' : 'text-ink-3')}>
            {humanize(name)}
          </span>
        ))}
      </div>
    </div>
  );
}
