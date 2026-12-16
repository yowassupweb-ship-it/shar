import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { visibleBox } from '@/shared/platform/viewport';
import { useEscape } from '@/shared/ui/overlay';
import { motion } from '../motion/chatMotion';

/** Долгое нажатие. Между реакциями и действиями остаётся само сообщение. */
export type FocusShot = {
  /** Копия строки сообщения (cloneNode) — вставляется как есть. */
  clone: HTMLElement;
  /** Где строка стоит на экране. */
  rect: { top: number; left: number; width: number; height: number };
  /** Где пузырь: под ним встаёт меню. */
  bubble: { top: number; left: number; right: number; bottom: number };
  mine: boolean;
  row: HTMLElement;
  /** Значения CARRIED_VARS с пузыря: копия стоит вне .cxn/.cxm-list и без них теряет вид пузыря. */
  vars: Record<string, string>;
};

const GAP = 10;
const MARGIN = 10;
/** Токены, которые копия сообщения берёт у ленты. Подложка, хвост и скругление объявлены на .cxn
 *  (--bubble-in/out, --bubble-radius, --cxn-bubble-max), кегль — на .cxm-list (--msg-font).
 *  Портал стоит вне этих контейнеров, var() не находит значения: подложка пропадает,
 *  хвост красится в чёрный (fill: var(--bubble-bg)), шрифт откатывается к --text-md.
 *  Переносим вычисленные значения с нажатого пузыря на контейнер копии. */
const CARRIED_VARS = [
  '--bubble-in', '--bubble-out', '--on-bubble-in', '--on-bubble-out',
  '--on-bubble-out-muted', '--bubble-radius', '--cxn-bubble-max', '--msg-font',
] as const;

export function focusShot(row: HTMLElement, bubbleEl: HTMLElement): FocusShot {
  const r = row.getBoundingClientRect();
  const b = bubbleEl.getBoundingClientRect();
  const clone = row.cloneNode(true) as HTMLElement;
  clone.removeAttribute('id');
  const computed = getComputedStyle(bubbleEl);
  const vars: Record<string, string> = {};
  for (const name of CARRIED_VARS) {
    const value = computed.getPropertyValue(name).trim();
    if (value) vars[name] = value;
  }
  return {
    clone,
    vars,
    row,
    rect: { top: r.top, left: r.left, width: r.width, height: r.height },
    bubble: { top: b.top, left: b.left, right: b.right, bottom: b.bottom },
    mine: row.dataset.mine === 'true',
  };
}

export function BubbleFocus({ shot, closing, onClose, reactions, children }: {
  shot: FocusShot; closing: boolean; onClose: () => void; reactions: ReactNode; children: ReactNode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const shotEl = useRef<HTMLDivElement>(null);
  const quick = useRef<HTMLDivElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const tap = useRef<{ x: number; y: number; id: number } | null>(null);
  useEscape(onClose, closing);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    for (const [name, value] of Object.entries(shot.vars)) el.style.setProperty(name, value);
    shot.clone.inert = true;
    el.replaceChildren(shot.clone);
    const prev = shot.row.style.visibility;
    shot.row.style.visibility = 'hidden';
    return () => { shot.row.style.visibility = prev; };
  }, [shot]);

  // Считаем высоту обеих панелей после раскладки. При нехватке места у длинного
  // сообщения остаётся отрывок, а список действий прокручивается независимо.
  useLayoutEffect(() => {
    const col = column.current;
    const bubble = shotEl.current;
    const lower = actions.current;
    if (!col || !bubble || !lower || closing) return;
    function layout() {
      if (!col || !bubble || !lower) return;
      const box = visibleBox();
      const safe = getComputedStyle(col);
      const top = box.top + Math.max(MARGIN, parseFloat(safe.paddingTop) || 0);
      const bottom = box.bottom - Math.max(MARGIN, parseFloat(safe.paddingBottom) || 0);
      const upperH = quick.current ? quick.current.offsetHeight + GAP : 0;
      const remaining = bottom - top - upperH - GAP;
      lower.style.maxHeight = Math.max(100, remaining - 76) + 'px';
      const max = Math.max(60, remaining - lower.offsetHeight);
      bubble.style.maxHeight = max + 'px';
      bubble.toggleAttribute('data-clamped', bubble.scrollHeight > max + 1);
      const total = upperH + bubble.offsetHeight + GAP + lower.offsetHeight;
      const y = Math.max(top, Math.min(shot.rect.top - upperH, bottom - total));
      col.style.marginTop = y - parseFloat(safe.paddingTop) + 'px';
      for (const panel of [quick.current, lower]) {
        if (!panel) continue;
        const left = shot.mine ? shot.bubble.right - panel.offsetWidth : shot.bubble.left;
        panel.style.marginLeft = Math.max(MARGIN, Math.min(left, box.width - panel.offsetWidth - MARGIN)) + 'px';
      }
    }
    layout();
    const observer = new ResizeObserver(layout);
    observer.observe(lower);
    if (quick.current) observer.observe(quick.current);
    window.visualViewport?.addEventListener('resize', layout);
    window.visualViewport?.addEventListener('scroll', layout);
    return () => {
      observer.disconnect();
      window.visualViewport?.removeEventListener('resize', layout);
      window.visualViewport?.removeEventListener('scroll', layout);
    };
  }, [shot, closing, children, reactions]);

  useLayoutEffect(() => {
    const el = shotEl.current;
    if (!el || !motion.canMove()) return;
    const distance = (closing ? shot.row.getBoundingClientRect().top : shot.rect.top) - el.getBoundingClientRect().top;
    // У длинного текста начало может находиться на несколько экранов выше пальца.
    const delta = Math.max(-100, Math.min(140, distance));
    const start = { transform: `translateY(${delta}px)`, opacity: closing || delta !== distance ? 0 : 1 };
    const end = { transform: 'translateY(0)', opacity: 1 };
    const anim = el.animate(closing ? [end, { ...start, opacity: 1, offset: .7 }, start] : [start, end],
      { duration: closing ? 174 : 265, easing: closing ? 'cubic-bezier(.42,0,.26,1)' : 'cubic-bezier(.22,.82,.22,1)', fill: 'both' });
    // В конце движения передаём изображение настоящей строке, включая новую реакцию.
    const timer = closing ? window.setTimeout(() => { shot.row.style.visibility = ''; }, 132) : undefined;
    return () => { anim.cancel(); window.clearTimeout(timer); };
  }, [shot, closing]);

  const root = document.querySelector<HTMLElement>('.nx') || document.body;
  return createPortal(
    <div className="cxm-focus" data-closing={closing || undefined} inert={closing}>
      <div className="cxm-focus-scrim" aria-hidden="true" />
      <div className="cxm-focus-scroll"
        onPointerDown={(e) => {
          tap.current = (e.target as HTMLElement).closest('.cxm-focus-panel') ? null
            : { x: e.clientX, y: e.clientY, id: e.pointerId };
        }}
        onPointerUp={(e) => {
          const t = tap.current;
          tap.current = null;
          if (t && t.id === e.pointerId && Math.hypot(e.clientX - t.x, e.clientY - t.y) <= 10) onClose();
        }}
        onPointerCancel={() => { tap.current = null; }}
      >
        <div ref={column} className="cxm-focus-column" data-mine={shot.mine || undefined}>
          {reactions && <div ref={quick} className="cxm-focus-panel">{reactions}</div>}
          <div ref={shotEl} className="cxm-focus-shot" aria-hidden="true"
            style={{ marginLeft: shot.rect.left, width: shot.rect.width }}>
            <div ref={host} className="cxm-focus-lift" style={{ transformOrigin: shot.mine ? 'right center' : 'left center' }} />
          </div>
          <div ref={actions} className="cxm-focus-panel">{children}</div>
        </div>
      </div>
    </div>, root,
  );
}
