'use client';

import React, { useEffect, useRef, useState } from 'react';
import { motionAllowed } from '@/lib/motion';

const MAX_TILT = 4; // degrees

/**
 * One listener for the whole app: tilts `.tilt` cards under the pointer, drifts `[data-drift]`
 * objects, and shows `data-tip` texts. Nothing runs while the pointer is still.
 */
export function Tactile() {
  const tipRef = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function' || !matchMedia('(pointer: fine)').matches) return;
    let frame = 0;
    let latest: PointerEvent | null = null;
    let tilted: HTMLElement | null = null;

    const release = () => {
      tilted?.style.removeProperty('--rx');
      tilted?.style.removeProperty('--ry');
      tilted = null;
    };
    const update = () => {
      frame = 0;
      if (!latest || !motionAllowed()) return;
      const { clientX, clientY, target } = latest;
      const card = target instanceof Element ? target.closest<HTMLElement>('.tilt') : null;
      if (card !== tilted) release();
      if (card) {
        const box = card.getBoundingClientRect();
        const x = (clientX - box.left) / box.width;
        const y = (clientY - box.top) / box.height;
        card.style.setProperty('--ry', `${(x - 0.5) * 2 * MAX_TILT}deg`);
        card.style.setProperty('--rx', `${(0.5 - y) * 2 * MAX_TILT}deg`);
        card.style.setProperty('--px', `${x * 100}%`);
        card.style.setProperty('--py', `${y * 100}%`);
        tilted = card;
      }
      for (const object of document.querySelectorAll<HTMLElement>('[data-drift]')) {
        object.style.setProperty('--dx', String((clientX / innerWidth - 0.5) * -2));
        object.style.setProperty('--dy', String((clientY / innerHeight - 0.5) * -2));
      }
    };
    const onMove = (event: PointerEvent) => {
      latest = event;
      frame ||= requestAnimationFrame(update);
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', release);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', release);
    };
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tabbedAt = 0;
    const place = (anchor: Element) => {
      const element = tipRef.current;
      if (!element) return;
      const box = anchor.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = element;
      const x = Math.min(Math.max(box.left + box.width / 2 - width / 2, 8), innerWidth - width - 8);
      const above = box.top - height - 8;
      element.style.left = `${x}px`;
      element.style.top = `${above > 8 ? above : box.bottom + 8}px`;
    };
    const show = (event: Event) => {
      const anchor = event.target instanceof Element ? event.target.closest('[data-tip]') : null;
      clearTimeout(timer);
      if (!anchor || (event.type === 'focusin' && event.timeStamp - tabbedAt > 100)) {
        setTip(null);
        return;
      }
      timer = setTimeout(
        () => {
          setTip(anchor.getAttribute('data-tip'));
          tipRef.current?.showPopover?.();
          requestAnimationFrame(() => place(anchor));
        },
        event.type === 'focusin' ? 0 : 250,
      );
    };
    const hide = () => {
      clearTimeout(timer);
      setTip(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Tab') tabbedAt = event.timeStamp;
      if (event.key === 'Escape') hide();
    };
    document.addEventListener('pointerover', show);
    document.addEventListener('focusin', show);
    document.addEventListener('focusout', hide);
    document.addEventListener('pointerdown', hide);
    document.addEventListener('scroll', hide, { capture: true, passive: true });
    document.addEventListener('keydown', onKey, { capture: true });
    return () => {
      hide();
      document.removeEventListener('pointerover', show);
      document.removeEventListener('focusin', show);
      document.removeEventListener('focusout', hide);
      document.removeEventListener('pointerdown', hide);
      document.removeEventListener('scroll', hide, { capture: true });
      document.removeEventListener('keydown', onKey, { capture: true });
    };
  }, []);

  useEffect(() => {
    if (tip === null) tipRef.current?.hidePopover?.();
  }, [tip]);

  // Hidden from screen readers: the element pointed at already carries the same words
  return (
    <div
      ref={tipRef}
      popover="manual"
      aria-hidden="true"
      className="drop-in pointer-events-none fixed inset-auto m-0 max-w-xs whitespace-pre-line rounded border-0 bg-ink px-2.5 py-1.5 text-xs font-medium text-canvas shadow-raised"
    >
      {tip}
    </div>
  );
}
