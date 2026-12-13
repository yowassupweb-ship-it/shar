import { useEffect, type RefObject } from 'react';

/**
 * Пинч-зум документа внутри просмотрщика — без раззумирования всего Шара.
 *
 * Вьюпорт приложения запрещает масштабирование страницы (`user-scalable=no`):
 * иначе на телефоне вместе с документом уезжает весь интерфейс. Поэтому
 * масштаб меняем сами — CSS-свойством `zoom` у содержимого области прокрутки.
 * `zoom` меняет и раскладку, поэтому документ честно становится шире/выше и
 * прокручивается как обычная страница, а не «наезжает» на соседей.
 *
 * Жест считается на контейнере просмотра: два пальца — масштаб вокруг их
 * середины; двойной тап — 100 % / 200 %. PDF сюда не подключается: у него
 * свой рендер и свой масштаб (PdfViewer).
 */
export function usePinchZoom(hostRef: RefObject<HTMLElement | null>, enabled: boolean) {
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !enabled) return undefined;

    const MIN = 1;
    const MAX = 4;

    const scrollerAt = (target: EventTarget | null): HTMLElement | null =>
      (target instanceof Element ? target.closest<HTMLElement>('.npv-scroll') : null);

    const apply = (zoom: number) => {
      host.style.setProperty('--npv-zoom', String(zoom));
    };

    let pinch: { d: number; zoom: number; mx: number; my: number; cx: number; cy: number; scroll: HTMLElement } | null = null;
    let tap = { time: 0, x: 0, y: 0 };
    let one = { x: 0, y: 0, moved: false };

    const dist = (a: Touch, b: Touch) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

    const onStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        const scroll = scrollerAt(e.target);
        if (!scroll) return;
        const r = scroll.getBoundingClientRect();
        const mx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left;
        const my = (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top;
        const zoom = Number(getComputedStyle(host).getPropertyValue('--npv-zoom')) || 1;
        pinch = {
          d: Math.max(1, dist(e.touches[0], e.touches[1])),
          zoom,
          mx, my,
          // Точка документа под пальцами — её и держим на месте при масштабе.
          cx: (scroll.scrollLeft + mx) / zoom,
          cy: (scroll.scrollTop + my) / zoom,
          scroll,
        };
        one.moved = true;
        return;
      }
      if (e.touches.length === 1) {
        one = { x: e.touches[0].clientX, y: e.touches[0].clientY, moved: false };
      }
    };

    const onMove = (e: TouchEvent) => {
      if (e.touches.length === 1 && !one.moved) {
        const dx = e.touches[0].clientX - one.x;
        const dy = e.touches[0].clientY - one.y;
        if (Math.abs(dx) > 8 || Math.abs(dy) > 8) one.moved = true;
      }
      const p = pinch;
      if (!p || e.touches.length !== 2) return;
      e.preventDefault();
      const next = Math.max(MIN, Math.min(MAX, p.zoom * (dist(e.touches[0], e.touches[1]) / p.d)));
      apply(next);
      // После пересчёта раскладки возвращаем взгляд на ту же точку документа.
      requestAnimationFrame(() => {
        p.scroll.scrollLeft = p.cx * next - p.mx;
        p.scroll.scrollTop = p.cy * next - p.my;
      });
    };

    const onEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) pinch = null;
      if (e.touches.length > 0 || e.changedTouches.length !== 1) return;
      const t = e.changedTouches[0];
      const scroll = scrollerAt(e.target);
      if (!scroll || one.moved) return;
      const now = Date.now();
      const doubleTap = now - tap.time < 320 && Math.hypot(t.clientX - tap.x, t.clientY - tap.y) < 28;
      if (!doubleTap) { tap = { time: now, x: t.clientX, y: t.clientY }; return; }
      tap = { time: 0, x: 0, y: 0 };
      const r = scroll.getBoundingClientRect();
      const x = t.clientX - r.left;
      const y = t.clientY - r.top;
      const zoom = Number(getComputedStyle(host).getPropertyValue('--npv-zoom')) || 1;
      const next = zoom > 1.01 ? 1 : 2;
      const cx = (scroll.scrollLeft + x) / zoom;
      const cy = (scroll.scrollTop + y) / zoom;
      apply(next);
      requestAnimationFrame(() => {
        scroll.scrollLeft = cx * next - x;
        scroll.scrollTop = cy * next - y;
      });
      if (e.cancelable) e.preventDefault();
    };

    // Пока масштаб не меняли — переменной нет, CSS берёт 1.
    host.setAttribute('data-pinch', '');
    host.addEventListener('touchstart', onStart, { passive: true });
    host.addEventListener('touchmove', onMove, { passive: false });
    host.addEventListener('touchend', onEnd);
    host.addEventListener('touchcancel', onEnd);
    return () => {
      host.removeAttribute('data-pinch');
      host.style.removeProperty('--npv-zoom');
      host.removeEventListener('touchstart', onStart);
      host.removeEventListener('touchmove', onMove);
      host.removeEventListener('touchend', onEnd);
      host.removeEventListener('touchcancel', onEnd);
    };
  }, [hostRef, enabled]);
}
