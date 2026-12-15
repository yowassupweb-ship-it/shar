import { useEffect, useRef, useState, type RefObject } from 'react';

/** Высота блока с круглым аватаром: 24px сверху + 128px аватар + 8px снизу. */
export const PROFILE_PHOTO_H = 160;
const OPEN_MIN = 180;
const OPEN_MAX = 300;

/**
 * Обложка профиля как в Telegram: круглый аватар вверху, а если потянуть
 * содержимое вниз в самом начале прокрутки — раскрывается полная фотография.
 * Отпустили раньше трети — возвращается; потянули вверх у открытой — сворачивается.
 * Жест пишется в ref, координата обложки — в состояние (его читает разметка).
 */
export function useProfileCover(enabled = true) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [dragging, setDragging] = useState(false);
  const heightRef = useRef(0);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !enabled) return undefined;
    const openTarget = () => Math.max(OPEN_MIN, Math.min(OPEN_MAX, Math.round(el.clientWidth * 0.62)));
    const setH = (h: number) => {
      const v = Math.max(0, Math.round(h));
      heightRef.current = v;
      setHeight(v);
    };
    const g = {
      active: false, pointer: false, startY: 0, startX: 0, startH: 0, lastY: 0, lastT: 0, v: 0,
      moved: false, open: false, touchId: -1,
    };
    let suppressClick = false;
    let suppressTimer = 0;
    const suppress = () => {
      suppressClick = true;
      window.clearTimeout(suppressTimer);
      suppressTimer = window.setTimeout(() => { suppressClick = false; }, 120);
    };

    const start = (y: number, x: number, pointer: boolean, touchId = -1) => {
      if (el.scrollTop > 0) return;
      g.active = true;
      g.pointer = pointer;
      g.startY = g.lastY = y;
      g.startX = x;
      g.lastT = performance.now();
      g.startH = heightRef.current;
      g.v = 0;
      g.moved = false;
      g.open = heightRef.current > 0;
      g.touchId = touchId;
    };

    const move = (y: number, x: number, ev: Event | null) => {
      if (!g.active) return;
      const dy = y - g.startY;
      const now = performance.now();
      const dt = Math.max(1, now - g.lastT);
      g.v = (y - g.lastY) / dt;
      g.lastY = y;
      g.lastT = now;
      if (Math.abs(dy) > 4 && Math.abs(dy) >= Math.abs(x - g.startX)) g.moved = true;

      if (g.startH === 0 && dy <= 0) {
        // Вернули палец выше старта при закрытой обложке — обычная прокрутка содержимого.
        if (heightRef.current > 0) { setDragging(false); setH(0); }
        if (dy < -3) g.active = false;
        return;
      }
      let next = g.startH + dy;
      const max = openTarget();
      if (g.startH === 0) next = Math.min(next, max);
      else if (next > max) next = max + (next - max) * 0.16;
      if (next <= 0 && dy < 0) {
        g.active = false;
        setDragging(false);
        setH(0);
        return;
      }
      if (ev && ev.cancelable) ev.preventDefault();
      setDragging(true);
      setH(next);
    };

    const end = () => {
      if (!g.active) return;
      g.active = false;
      setDragging(false);
      if (!g.moved) {
        // Это был тап, а не жест: обложку не трогаем.
        setH(g.startH);
        return;
      }
      const max = openTarget();
      const h = heightRef.current;
      let open: boolean;
      if (g.startH === 0) open = h > max * 0.33 || (g.v > 0.35 && h > 22);
      else open = !(h < max * 0.5 || (g.v < -0.35 && h < max * 0.86));
      setH(open ? max : 0);
      suppress();
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        if (g.active) { g.active = false; setDragging(false); }
        return;
      }
      const t = e.touches[0];
      start(t.clientY, t.clientX, false, t.identifier);
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!g.active || g.pointer) return;
      const t = Array.from(e.touches).find((item) => item.identifier === g.touchId);
      if (!t) return;
      move(t.clientY, t.clientX, e);
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (g.pointer) return;
      if (g.active && !Array.from(e.touches).some((item) => item.identifier === g.touchId)) end();
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      const control = target?.closest('button, a, input, textarea, select, label, [role="button"]');
      // Тянуть обложку мышью можно и с круглого аватара (это кнопка просмотра): без движения это обычный клик.
      if (control && !target?.closest('.cxf-photo-btn')) return;
      start(e.clientY, e.clientX, true);
      if (!g.active) return;
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerUp);
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!g.active || !g.pointer) return;
      move(e.clientY, e.clientX, e);
    };
    const onPointerUp = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      if (g.pointer) end();
    };
    const onClickCapture = (e: MouseEvent) => {
      if (!suppressClick) return;
      suppressClick = false;
      e.preventDefault();
      e.stopPropagation();
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });
    el.addEventListener('pointerdown', onPointerDown);
    el.addEventListener('click', onClickCapture, true);
    return () => {
      window.clearTimeout(suppressTimer);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      el.removeEventListener('pointerdown', onPointerDown);
      el.removeEventListener('click', onClickCapture, true);
    };
  }, [enabled]);

  return { bodyRef: bodyRef as RefObject<HTMLDivElement>, height, dragging };
}
