import React from 'react';
import type { Tone } from '@/lib/status';

/** Three quarters of a circle, open at the bottom. Angles in degrees, clockwise from the top. */
const START = -135;
const SWEEP = 270;

function point(angle: number, radius: number): string {
  const rad = ((angle - 90) * Math.PI) / 180;
  return `${(80 + Math.cos(rad) * radius).toFixed(2)} ${(80 + Math.sin(rad) * radius).toFixed(2)}`;
}
const arc = (radius: number) =>
  `M${point(START, radius)} A${radius} ${radius} 0 1 1 ${point(START + SWEEP, radius)}`;

/** A share of a whole, from 0 to 1, as an enamel band in a milled groove. Null draws it empty. */
export function Dial({
  value,
  label,
  note,
  tone = 'done',
  testId,
}: {
  value: number | null;
  label: string;
  note: string;
  tone?: Tone;
  testId?: string;
}) {
  const share = Math.min(Math.max(value ?? 0, 0), 1);
  return (
    <dl className="flex flex-col items-center px-2 py-5 text-center sm:px-4">
      <dt className="font-medium text-ink-2">{label}</dt>
      <dd className="relative mt-2">
        <svg viewBox="0 0 160 136" className="h-28 w-auto sm:h-36" aria-hidden="true">
          <path
            d={arc(62)}
            fill="none"
            stroke="rgb(var(--sunken))"
            strokeWidth="17"
            strokeLinecap="round"
          />
          <path
            d={arc(62)}
            fill="none"
            stroke="rgb(var(--shade) / 0.16)"
            strokeWidth="17"
            strokeLinecap="round"
            mask="url(#dial-groove)"
          />
          {share > 0 && (
            <g className="dial" style={{ '--share': share * 100 } as React.CSSProperties}>
              <path
                d={arc(62)}
                transform="translate(0.8 2)"
                fill="none"
                stroke={`color-mix(in srgb, rgb(var(--${tone})) 62%, black)`}
                strokeWidth="11"
                strokeLinecap="round"
                pathLength={100}
              />
              <path
                d={arc(62)}
                fill="none"
                stroke={`rgb(var(--${tone}))`}
                strokeWidth="11"
                strokeLinecap="round"
                pathLength={100}
              />
              <path
                d={arc(65)}
                fill="none"
                stroke="rgb(255 255 255 / 0.24)"
                strokeWidth="1.4"
                strokeLinecap="round"
                pathLength={100}
              />
            </g>
          )}
          {Array.from({ length: 11 }, (_, i) => {
            const angle = START + (SWEEP / 10) * i;
            return (
              <path
                key={i}
                d={`M${point(angle, 48)} L${point(angle, i % 5 === 0 ? 41 : 45)}`}
                stroke="rgb(var(--line-strong))"
                strokeWidth={i % 5 === 0 ? 1.6 : 1}
              />
            );
          })}
          <defs>
            <mask id="dial-groove">
              <path d={arc(62)} stroke="white" strokeWidth="17" strokeLinecap="round" fill="none" />
              <path
                d={arc(62)}
                transform="translate(0.8 1.8)"
                stroke="black"
                strokeWidth="16"
                strokeLinecap="round"
                fill="none"
              />
            </mask>
          </defs>
        </svg>
        <span
          data-testid={testId}
          style={{ fontStretch: '108%' }}
          className="absolute inset-x-0 top-[2.7rem] text-xl font-semibold sm:top-[3.6rem] sm:text-2xl"
        >
          {value === null ? '–' : `${Math.round(share * 100)}%`}
        </span>
      </dd>
      <dd className="text-xs text-ink-2">{note}</dd>
    </dl>
  );
}
