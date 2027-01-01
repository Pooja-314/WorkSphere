import React from 'react';
import { cx, Tile } from '@/components/ui';

/** Results in a row, newest on the right: one tile each, short and crossed where it failed. */
export function RunStrip({
  results,
}: {
  results: Array<{ id: string; ok: boolean | null; label: string }>;
}) {
  if (results.length < 2) return null;
  return (
    <div aria-hidden="true" className="flex items-end gap-1 border-b border-line px-4 pb-3 pt-3.5">
      {[...results].reverse().map((result, i) => (
        <Tile
          key={result.id}
          tone={result.ok === false ? 'blocked' : result.ok ? 'done' : 'review'}
          data-tip={result.label}
          style={{ animationDelay: `${i * 25}ms` }}
          className={cx(
            'drop-in min-w-0 max-w-6 flex-1 overflow-hidden rounded-[3px]',
            result.ok === false ? 'h-3.5' : result.ok ? 'h-6' : 'h-5',
          )}
        />
      ))}
    </div>
  );
}
