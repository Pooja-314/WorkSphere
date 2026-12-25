import React from 'react';
import { cx } from '@/components/ui';

const TILES = ['--done', '--review', '--progress'];

/** Three tiles in a tray: the planning board at its smallest. */
export function Logo({ inverse = false }: { inverse?: boolean }) {
  return (
    <span className="inline-flex w-fit items-center gap-2.5">
      <span
        aria-hidden="true"
        className={cx(
          'flex h-7 items-end gap-[3px] rounded-[7px] p-[5px] pb-[7px]',
          inverse ? 'bg-black/25' : 'well',
        )}
      >
        {TILES.map((name, i) => (
          <span
            key={name}
            className="tile w-[7px] rounded-[2px]"
            style={
              { '--enamel': `var(${name})`, height: `${[14, 10, 6][i]}px` } as React.CSSProperties
            }
          />
        ))}
      </span>
      <span
        style={{ fontStretch: '116%' }}
        className={cx('text-lg font-bold leading-none', inverse ? 'text-[#f4f6f2]' : 'text-ink')}
      >
        WorkSphere
      </span>
    </span>
  );
}
