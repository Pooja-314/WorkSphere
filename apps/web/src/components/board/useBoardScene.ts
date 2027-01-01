'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
import type { BoardOptions, BoardScene } from '@/lib/board/scene';
import { motionAllowed } from '@/lib/motion';

/** Set once the board has proved too slow here, for as long as the page stays open. */
let tooSlow = false;

function canDraw3d(): boolean {
  if (tooSlow) return false;
  const connection = (navigator as { connection?: { saveData?: boolean } }).connection;
  if (connection?.saveData) return false;
  // Refuses software rendering, which would make the whole page slow
  const probe = document
    .createElement('canvas')
    .getContext('webgl2', { failIfMajorPerformanceCaveat: true });
  if (!probe) return false;
  // Some browsers do not admit to it, but the renderer's name does
  const info = probe.getExtension('WEBGL_debug_renderer_info');
  const name = String(info ? probe.getParameter(info.UNMASKED_RENDERER_WEBGL) : '');
  probe.getExtension('WEBGL_lose_context')?.loseContext();
  return !/swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
}

/**
 * Loads the 3D board once the page is usable. Stays null on small screens, with data saver on,
 * and where 3D is missing or fails, so callers always need a flat version underneath.
 */
export function useBoardScene(
  canvas: RefObject<HTMLCanvasElement | null>,
  options: Omit<BoardOptions, 'reducedMotion'>,
  minWidth: number,
): BoardScene | null {
  const [scene, setScene] = useState<BoardScene | null>(null);
  const [wide, setWide] = useState(false);
  const latest = useRef(options);
  latest.current = options;

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(`(min-width: ${minWidth}px)`);
    const update = () => setWide(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, [minWidth]);

  useEffect(() => {
    const element = canvas.current;
    if (!element || !wide || !canDraw3d()) return;
    let current: BoardScene | null = null;
    let cancelled = false;
    const lost = (event: Event) => {
      event.preventDefault();
      setScene(null);
    };
    void Promise.all([
      import('@/lib/board/scene'),
      document.fonts?.load('600 40px "Archivo Variable"'),
    ])
      .then(([{ BoardScene }]) => {
        if (cancelled) return;
        current = new BoardScene(element, {
          ...latest.current,
          reducedMotion: !motionAllowed(),
          onHover: (...args) => latest.current.onHover?.(...args),
          onPick: (id) => latest.current.onPick?.(id),
          onSlow: () => {
            tooSlow = true;
            current?.dispose();
            current = null;
            setScene(null);
          },
          onLayout: (lanes) => latest.current.onLayout?.(lanes),
        });
        element.addEventListener('webglcontextlost', lost);
        setScene(current);
      })
      .catch(() => undefined); // The flat version is already on screen
    return () => {
      cancelled = true;
      element.removeEventListener('webglcontextlost', lost);
      current?.dispose();
      setScene(null);
    };
  }, [canvas, wide]);

  return scene;
}
