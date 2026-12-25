'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useBoardScene } from '@/components/board/useBoardScene';
import { cx } from '@/components/ui';
import { BENCH } from '@/lib/board/bench';
import { motionAllowed } from '@/lib/motion';

const NAMES = ['To do', 'In progress', 'Blocked', 'In review', 'Done'];
const YOU = 'you';

/** Lane by lane. Sample tiles only: nothing here claims to be anyone's work. */
const START: Array<[string, number]> = [
  [YOU, 0],
  ...[0, 0, 0, 0, 1, 1, 1, 2, 3, 3, 4, 4, 4, 4].map((lane, i): [string, number] => [`t${i}`, lane]),
];

/**
 * The board behind the sign-in form. `step` is how far the form is filled in, and moves one tile
 * along with it. Any tile can be clicked to move it on.
 */
export function IntroBoard({ step }: { step: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [lanes, setLanes] = useState(() => new Map(START));
  const moveOn = (id: string) =>
    setLanes((current) => {
      const next = new Map(current);
      const lane = next.get(id) ?? 0;
      next.delete(id); // Goes to the end, so it lands on top of its new lane
      next.set(id, lane === 1 ? 3 : (lane + 1) % NAMES.length);
      return next;
    });

  const scene = useBoardScene(
    canvas,
    {
      bench: BENCH,
      engraved: NAMES,
      neighbour: true,
      view: { azimuth: -0.5, elevation: 0.68, margin: 1.16, shiftX: -0.015, shiftY: -0.13 },
      onPick: moveOn,
    },
    1024,
  );

  useEffect(() => {
    scene?.setTiles([...lanes].map(([id, lane]) => ({ id, lane, overdue: id === 't7' })));
  }, [scene, lanes]);

  // Shows what the board does, twice, and then leaves it to the visitor
  useEffect(() => {
    if (!scene || !motionAllowed()) return;
    const timers = [setTimeout(() => moveOn('t4'), 1900), setTimeout(() => moveOn('t8'), 3000)];
    return () => timers.forEach(clearTimeout);
  }, [scene]);

  useEffect(() => {
    const lane = [0, 1, 3][Math.min(step, 2)]!;
    setLanes((current) => {
      if (current.get(YOU) === lane) return current;
      const next = new Map(current);
      next.delete(YOU);
      return next.set(YOU, lane);
    });
  }, [step]);

  useEffect(() => {
    if (!scene) return;
    const steer = (event: PointerEvent) =>
      scene.steer((event.clientX / innerWidth) * 2 - 1, 1 - (event.clientY / innerHeight) * 2);
    window.addEventListener('pointermove', steer, { passive: true });
    return () => window.removeEventListener('pointermove', steer);
  }, [scene]);

  return (
    <canvas
      ref={canvas}
      aria-hidden="true"
      className={cx(
        'absolute inset-0 h-full w-full transition-opacity duration-700 max-lg:hidden',
        scene ? 'opacity-100' : 'opacity-0',
      )}
    />
  );
}
