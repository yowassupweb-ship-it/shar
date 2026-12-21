import { useCallback, useLayoutEffect, useRef } from 'react';

/** Размер, ограниченный текущим окном, и выбор человека храним раздельно.
 * При разворачивании окна панель возвращается к выбранной ширине. */
export default function Splitter({
  containerRef, cssVar, storageKey, min, max = Infinity, initial, label, edge = 'right', maxRatio = 0.5,
  savedWidth, onCommit, className = '', relativeTo = 'container',
}: {
  containerRef: React.RefObject<HTMLElement | null>;
  cssVar: string;
  storageKey?: string;
  min: number;
  max?: number;
  initial: number;
  label: string;
  edge?: 'right' | 'left';
  maxRatio?: number;
  relativeTo?: 'window' | 'container';
  /** Для панелей, которые уже сохраняют ширину в собственном хранилище. */
  savedWidth?: number;
  onCommit?: (width: number) => void;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const preferred = useRef(initial);
  const width = useRef(initial);
  const available = useRef(0);
  const cancelDrag = useRef<(() => void) | null>(null);
  const dir = edge === 'left' ? -1 : 1;

  const apply = useCallback((w: number, persist = false) => {
    const limit = Math.max(min, Math.min(max, Math.round(available.current * maxRatio)));
    const next = Math.round(Math.max(min, Math.min(limit, w)));
    width.current = next;
    const el = ref.current;
    // При первом рендере layout-эффект дочернего элемента запускается до привязки ref родителя.
    (containerRef.current ?? el?.parentElement)?.style.setProperty(cssVar, `${next}px`);
    el?.setAttribute('aria-valuenow', String(next));
    el?.setAttribute('aria-valuemax', String(limit));
    el?.setAttribute('aria-valuetext', `${next} px`);
    if (!persist) return;
    preferred.current = next;
    if (storageKey) {
      try { localStorage.setItem(storageKey, String(next)); } catch { /* приватное окно */ }
    }
    onCommit?.(next);
  }, [containerRef, cssVar, max, maxRatio, min, onCommit, storageKey]);

  useLayoutEffect(() => {
    let saved = savedWidth ?? initial;
    if (storageKey) {
      try { saved = Number(localStorage.getItem(storageKey)) || initial; } catch { /* приватное окно */ }
    }
    preferred.current = saved;
    // У раздела остаётся меньше места, когда сбоку открывается Ядро.
    const box = relativeTo === 'container' ? containerRef.current ?? ref.current?.parentElement : null;
    const measure = () => box?.clientWidth || window.innerWidth;
    available.current = measure();
    apply(saved);
    const resize = () => {
      const current = measure();
      if (available.current === current) return;
      cancelDrag.current?.();
      available.current = current;
      apply(preferred.current);
    };
    const observer = box ? new ResizeObserver(resize) : null;
    if (box) observer?.observe(box);
    else window.addEventListener('resize', resize);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', resize);
      cancelDrag.current?.();
    };
  }, [apply, initial, savedWidth, storageKey, containerRef, relativeTo]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !e.isPrimary || cancelDrag.current) return;
    e.preventDefault();
    const el = e.currentTarget;
    const root = containerRef.current;
    const { pointerId, clientX } = e;
    const start = width.current;
    let pending = start;
    let frame = 0;
    el.setPointerCapture(pointerId);
    root?.setAttribute('data-resizing', 'true');

    // Один пересчёт компоновки за кадр, даже если мышь посылает события чаще.
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      pending = start + dir * (ev.clientX - clientX);
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; apply(pending); });
    };
    const finish = (save: boolean) => {
      cancelAnimationFrame(frame);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', lost);
      el.removeEventListener('lostpointercapture', lost);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('keydown', escape, true);
      cancelDrag.current = null;
      if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
      root?.removeAttribute('data-resizing');
      if (save && pending !== start) apply(pending, true);
      else apply(preferred.current);
    };
    const cancel = () => finish(false);
    const up = (ev: PointerEvent) => { if (ev.pointerId === pointerId) finish(true); };
    const lost = (ev: PointerEvent) => { if (ev.pointerId === pointerId) cancel(); };
    const escape = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      cancel();
    };
    cancelDrag.current = cancel;
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', lost);
    el.addEventListener('lostpointercapture', lost);
    window.addEventListener('blur', cancel);
    window.addEventListener('keydown', escape, true);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (cancelDrag.current || e.metaKey || e.ctrlKey || e.altKey) return;
    const step = e.shiftKey ? 64 : 16;
    if (e.key === 'ArrowLeft') apply(width.current - dir * step, true);
    else if (e.key === 'ArrowRight') apply(width.current + dir * step, true);
    else if (e.key === 'Home') apply(min, true);
    else if (e.key === 'End') apply(max, true);
    else if (e.key === 'Enter') apply(initial, true);
    else return;
    e.stopPropagation();
    e.preventDefault();
  };

  return (
    <div
      ref={ref}
      className={`nx-splitter ${className}`.trim()}
      role="separator"
      data-edge={edge}
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuenow={initial}
      title={`${label}. Двойной щелчок или Enter для сброса`}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={() => apply(initial, true)}
    />
  );
}
