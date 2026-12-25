import React from 'react';
import { cx } from '@/components/ui';
import { MARKS, type Tone } from '@/lib/status';

export interface StackPart {
  label: string;
  count: number;
  tone: Tone;
}

const mix = (tone: Tone, amount: number, other: 'black' | 'white') =>
  `color-mix(in srgb, rgb(var(--${tone})) ${100 - amount}%, ${other})`;

/**
 * A project as a stack of enamel slabs, one per status. A slab is as thick as its share of the
 * tasks, so the stack is always the same height and only the proportions differ.
 */
export function IsoStack({
  parts,
  height = 64,
  size = 44,
  minSlab = 5,
  className,
}: {
  parts: StackPart[];
  height?: number;
  size?: number;
  /** Thinnest slab in pixels, so one task in a hundred can still be seen. */
  minSlab?: number;
  className?: string;
}) {
  const present = parts.filter((part) => part.count > 0);
  const total = present.reduce((sum, part) => sum + part.count, 0);
  const w = size / 2;
  const h = size / 4;
  const spread = 5;
  const room = spread * Math.max(present.length - 1, 0);
  const base = height + h + room;
  let y = base;
  const slabs = present.map((part) => {
    const bottom = y;
    const top = bottom - Math.max((part.count / total) * height, minSlab);
    y = top;
    return { ...part, top, bottom };
  });
  // The mark lies on the stack's top face, and on the front of any lower slab tall enough for it
  const onTop = (top: number) => {
    const scale = (0.85 * w) / 16;
    return `matrix(${scale} 0 0 ${scale / 2} ${w - scale * 8} ${top - scale * 4})`;
  };
  const onSide = (top: number, bottom: number) => {
    const scale = Math.min((bottom - top) * 0.62, w * 0.6) / 16;
    const middle = (top + bottom + h) / 2;
    return `matrix(${scale} ${scale / 2} 0 ${scale} ${w / 2 - scale * 8} ${middle - scale * 12})`;
  };
  const label =
    total === 0
      ? 'No tasks yet'
      : present.map((part) => `${part.count} ${part.label.toLowerCase()}`).join(', ');

  return (
    <svg
      role="img"
      aria-label={label}
      data-tip={label}
      viewBox={`-3 ${-h - 2} ${size + 12} ${base + h * 2 + 6}`}
      width={size + 12}
      height={base + h * 2 + 6}
      className={cx('shrink-0 overflow-visible', className)}
    >
      <path
        d={`M${w} ${base + h} L${size + 9} ${base + h * 0.55} L${size + 4} ${base - h * 0.4} L${w} ${base - h} Z`}
        fill="rgb(var(--shade) / 0.18)"
        style={{ filter: 'blur(2px)' }}
      />
      {total === 0 && (
        <path
          d={`M0 ${base} L${w} ${base - h} L${size} ${base} L${w} ${base + h} Z`}
          fill="rgb(var(--sunken))"
          stroke="rgb(var(--line-strong))"
          strokeDasharray="3 3"
        />
      )}
      {slabs.map(({ tone, label: name, top, bottom }, i) => (
        <g
          key={name}
          className="transition-transform duration-300 ease-out group-hover:[transform:translateY(calc(var(--up)*-1px))]"
          style={{ '--up': i * spread } as React.CSSProperties}
        >
          <path
            d={`M0 ${top} L${w} ${top + h} L${w} ${bottom + h} L0 ${bottom} Z`}
            fill={mix(tone, 10, 'black')}
          />
          <path
            d={`M${size} ${top} L${w} ${top + h} L${w} ${bottom + h} L${size} ${bottom} Z`}
            fill={mix(tone, 36, 'black')}
          />
          <path
            d={`M0 ${top} L${w} ${top - h} L${size} ${top} L${w} ${top + h} Z`}
            fill={mix(tone, 14, 'white')}
          />
          <path
            d={`M0 ${top} L${w} ${top + h} L${size} ${top}`}
            fill="none"
            stroke="rgb(255 255 255 / 0.3)"
            strokeWidth="0.8"
          />
          <path
            d={MARKS[tone]}
            className="mark"
            transform={i === slabs.length - 1 ? onTop(top) : onSide(top, bottom)}
            visibility={i === slabs.length - 1 || bottom - top >= 14 ? undefined : 'hidden'}
          />
        </g>
      ))}
    </svg>
  );
}
