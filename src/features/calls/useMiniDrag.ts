import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Свёрнутую полоску звонка можно перетаскивать по окну Шара: тянем за саму
 * полоску (кнопки управления не трогаем), позиция запоминается между запусками
 * и держится в пределах окна при его изменении. Короткий клик без движения
 * остаётся кликом (развернуть звонок).
 */

const STORAGE_KEY = 'nx:meeting-mini-pos';
const MARGIN = 8;
const DRAG_THRESHOLD = 5;

interface MiniPos {
  x: number;
  y: number;
}

function readPos(): MiniPos | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<MiniPos>;
    if (typeof parsed?.x === 'number' && typeof parsed?.y === 'number' && Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
      return { x: parsed.x, y: parsed.y };
    }
  } catch { /* нет localStorage или мусор — останется позиция по умолчанию */ }
  return null;
}

function clampPos(el: HTMLElement, x: number, y: number): MiniPos {
  const rect = el.getBoundingClientRect();
  const maxX = Math.max(MARGIN, window.innerWidth - rect.width - MARGIN);
  const maxY = Math.max(MARGIN, window.innerHeight - rect.height - MARGIN);
  return { x: Math.min(Math.max(x, MARGIN), maxX), y: Math.min(Math.max(y, MARGIN), maxY) };
}

export function useMiniDrag<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [pos, setPos] = useState<MiniPos | null>(null);
  const [dragging, setDragging] = useState(false);
  const posRef = useRef<MiniPos | null>(null);
  const drag = useRef<{ id: number; pointerX: number; pointerY: number; left: number; top: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);

  const livePos = useCallback((next: MiniPos | null) => {
    posRef.current = next;
    setPos(next);
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const saved = readPos();
    if (saved) livePos(clampPos(el, saved.x, saved.y));
    const onResize = () => {
      const current = posRef.current;
      if (!current) return;
      const next = clampPos(el, current.x, current.y);
      if (next.x !== current.x || next.y !== current.y) {
        livePos(next);
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [livePos]);

  const onPointerDown = (event: React.PointerEvent<T>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target as Element | null;
    if (target?.closest('.mcall-mini-btn')) return;
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    drag.current = {
      id: event.pointerId,
      pointerX: event.clientX,
      pointerY: event.clientY,
      left: rect.left,
      top: rect.top,
      moved: false,
    };
    // Захват указателя — только когда началось движение: иначе обычный клик
    // по кнопке «Развернуть» уходил бы корневому div вместо кнопки.
  };

  const onPointerMove = (event: React.PointerEvent<T>) => {
    const state = drag.current;
    const el = ref.current;
    if (!state || !el || state.id !== event.pointerId) return;
    const dx = event.clientX - state.pointerX;
    const dy = event.clientY - state.pointerY;
    if (!state.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      state.moved = true;
      suppressClick.current = true;
      setDragging(true);
      try { el.setPointerCapture(event.pointerId); } catch { /* синтетическое событие */ }
    }
    livePos(clampPos(el, state.left + dx, state.top + dy));
  };

  const endDrag = (event: React.PointerEvent<T>) => {
    const state = drag.current;
    if (!state || state.id !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    try { ref.current?.releasePointerCapture(event.pointerId); } catch { /* уже отпущен */ }
    if (state.moved && posRef.current) {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(posRef.current)); } catch { /* ignore */ }
    }
    // Если после перетаскивания click не придёт, не съедаем следующий обычный клик.
    if (state.moved) window.setTimeout(() => { suppressClick.current = false; }, 0);
  };

  const onClickCapture = (event: React.MouseEvent<T>) => {
    if (!suppressClick.current) return;
    suppressClick.current = false;
    event.preventDefault();
    event.stopPropagation();
  };

  return {
    ref,
    pos,
    dragging,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onClickCapture,
    },
  };
}
