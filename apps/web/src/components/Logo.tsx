import React from 'react';
import { Tile } from '@/components/ui';

const TILES = ['done', 'review', 'progress'] as const;

/** Three tiles in a tray: the planning board at its smallest. */
export function Logo() {
  return (
    <span className="inline-flex w-fit items-center gap-2.5">
      <span
        aria-hidden="true"
        className="well flex h-7 items-end gap-[3px] !rounded-[7px] p-[5px] pb-[7px]"
      >
        {TILES.map((name, i) => (
          <Tile
            key={name}
            tone={name}
            marked={false}
            className="w-[7px] rounded-[2px]"
            style={{ height: `${[14, 10, 6][i]}px` }}
          />
        ))}
      </span>
      <span style={{ fontStretch: '116%' }} className="text-lg font-bold leading-none text-ink">
        WorkSphere
      </span>
    </span>
  );
}
