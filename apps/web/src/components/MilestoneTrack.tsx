import React from 'react';
import { cx } from '@/components/ui';
import { formatDate, humanize } from '@/lib/format';
import type { MilestoneDto } from '@/lib/types';

const COLORS: Record<MilestoneDto['status'], string> = {
  OPEN: 'var(--progress)',
  COMPLETED: 'var(--done)',
  ARCHIVED: 'var(--todo)',
};

/** Dated milestones on a rail, spaced by their real dates, with today marked. */
export function MilestoneTrack({ milestones }: { milestones: MilestoneDto[] }) {
  const dated = milestones
    .filter((m): m is MilestoneDto & { dueDate: string } => Boolean(m.dueDate))
    .map((m) => ({ ...m, time: Date.parse(m.dueDate) }))
    .sort((a, b) => a.time - b.time);
  if (dated.length === 0) return null;
  const now = Date.now();
  const first = Math.min(now, dated[0]!.time);
  const last = Math.max(now, dated.at(-1)!.time);
  const at = (time: number) => (last === first ? 50 : 4 + ((time - first) / (last - first)) * 92);

  return (
    <div className="px-5 pb-3 pt-9" aria-hidden="true">
      <div className="well relative h-3 rounded-full">
        <span
          className="grow-x absolute inset-y-[3px] left-[3px] rounded-full bg-ink-3/60"
          style={{ width: `calc(${at(now)}% - 3px)` }}
        />
        <span
          className="absolute -top-6 -translate-x-1/2 text-xs font-medium text-ink-2"
          style={{ left: `${Math.min(Math.max(at(now), 6), 94)}%` }}
        >
          Today
        </span>
        <span
          className="absolute -top-1.5 h-6 w-0.5 -translate-x-1/2 bg-ink"
          style={{ left: `${at(now)}%` }}
        />
        {dated.map((m, i) => (
          <span
            key={m.id}
            data-tip={`${m.title}\n${formatDate(m.dueDate)}, ${humanize(m.status).toLowerCase()}`}
            className={cx(
              'tile drop-in absolute top-1/2 -ml-2.5 -mt-2.5 h-5 w-5 rounded-[5px] transition-transform duration-200 hover:-translate-y-1',
            )}
            style={
              {
                left: `${at(m.time)}%`,
                '--enamel': COLORS[m.status],
                animationDelay: `${150 + i * 70}ms`,
              } as React.CSSProperties
            }
          />
        ))}
      </div>
      <div className="mt-2.5 flex justify-between text-xs text-ink-3">
        <span>{formatDate(new Date(first).toISOString())}</span>
        <span>{formatDate(new Date(last).toISOString())}</span>
      </div>
    </div>
  );
}
