import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ENAMEL } from '@/lib/board/parts';
import { STATUS_TONES } from '@/lib/status';

const css = readFileSync(join(__dirname, '../src/app/globals.css'), 'utf8');

function readTheme(selector: string): Record<string, number[]> {
  const block = css.slice(css.indexOf(selector)).split('}')[0]!;
  return Object.fromEntries(
    [...block.matchAll(/--([\w-]+): (\d+) (\d+) (\d+);/g)].map((m) => [
      m[1]!,
      [m[2], m[3], m[4]].map(Number),
    ]),
  );
}

function luminance(rgb: number[]): number {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: number[], b: number[]): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
}

const TEXT = ['ink', 'ink-2', 'ink-3', 'accent', 'info', 'ok', 'warn', 'bad'];
const GROUNDS = ['canvas', 'surface', 'sunken', 'key-face'];
const TILES = ['todo', 'progress', 'blocked', 'review', 'done'];

describe.each([
  ['light', ':root {'],
  ['dark', '.dark,\n  .midnight {'],
])('%s palette (WCAG AA)', (_name, selector) => {
  const theme = readTheme(selector);
  const below = (pairs: string[][], minimum: number) =>
    pairs
      .map(([a, b]) => ({ pair: `${a} on ${b}`, ratio: contrast(theme[a!]!, theme[b!]!) }))
      .filter(({ ratio }) => ratio < minimum);

  it('keeps text readable on every surface', () => {
    const pairs = TEXT.flatMap((text) => GROUNDS.map((ground) => [text, ground]));
    const messages = ['accent', 'info', 'ok', 'warn', 'bad'].map((tone) => [tone, `${tone}-soft`]);
    const selected = ['ink', 'ink-2', 'ink-3', 'info'].map((text) => [text, 'accent-soft']);
    expect(below([...pairs, ...messages, ...selected, ['on-accent', 'accent']], 4.5)).toEqual([]);
  });

  it('keeps tiles, their marks and field edges visible', () => {
    const tiles = TILES.flatMap((tile) =>
      ['canvas', 'surface', 'sunken', 'glyph'].map((ground) => [tile, ground]),
    );
    const edges = ['canvas', 'surface', 'sunken'].map((ground) => ['line-strong', ground]);
    expect(below([...tiles, ...edges], 3)).toEqual([]);
  });
});

it('gives the 3D board the same status colours as the page', () => {
  const dark = readTheme('.dark,\n  .midnight {');
  for (const status of Object.keys(ENAMEL) as Array<keyof typeof ENAMEL>) {
    const [r, g, b] = dark[STATUS_TONES[status]]!;
    expect(ENAMEL[status]).toBe((r! << 16) | (g! << 8) | b!);
  }
});
