import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { visibleBox } from '@/shared/platform/viewport';

/**
 * Выделение сообщения долгим нажатием на телефоне — как в прежнем Шаре (и в Telegram, iMessage):
 * переписка размывается и темнеет, нажатое сообщение рисуется поверх резким и чуть приподнимается,
 * а реакции и действия — сразу под ним. Сообщение — копия его строки (вид пузыря держится на
 * .cxm-row[data-mine]), так что оно выглядит ровно как в ленте. При закрытии копия опускается
 * на место, размытие гаснет.
 */

export type FocusShot = {
  /** Копия строки сообщения (cloneNode) — вставляется как есть. */
  clone: HTMLElement;
  /** Где строка стоит на экране. */
  rect: { top: number; left: number; width: number; height: number };
  /** Где пузырь: под ним встаёт меню. */
  bubble: { top: number; left: number; right: number; bottom: number };
  mine: boolean;
  /** На сколько поднять сообщение, чтобы оно и меню под ним поместились на экране (≤ 0). */
  shift: number;
  /** Строка в ленте: пока копия открыта, её содержимое прячем — иначе под размытием видна вторая подложка. */
  row: HTMLElement;
  /** Значения CARRIED_VARS с пузыря: копия стоит вне .cxn/.cxm-list и без них теряет вид пузыря. */
  vars: Record<string, string>;
};

const GAP = 10;
const MARGIN = 10;
/** Высота меню с реакциями до того, как оно нарисовано, — с запасом. */
const MENU_ESTIMATE = 420;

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
  const box = visibleBox();
  let top = b.top;
  if (top + b.height + GAP + MENU_ESTIMATE > box.bottom - MARGIN) {
    top = Math.max(box.top + MARGIN, box.bottom - MARGIN - MENU_ESTIMATE - GAP - b.height);
  }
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
    shift: Math.min(0, top - b.top),
  };
}

/** Точка для меню: под пузырём, у его края со стороны автора. */
export function focusAnchor(shot: FocusShot) {
  return { x: shot.mine ? shot.bubble.right : shot.bubble.left, y: shot.bubble.bottom + shot.shift + GAP };
}

export function BubbleFocus({ shot, closing, onClose, children }: {
  shot: FocusShot; closing: boolean; onClose?: () => void;
  /** Меню действий — встаёт прямо под сообщением, у края его пузыря (со стороны автора). */
  children?: ReactNode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const shotEl = useRef<HTMLDivElement>(null);
  const menuRow = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    // Токены пузыря — на контейнер копии: её собственные объявления .cxn-bubble разрешатся от них.
    for (const [name, value] of Object.entries(shot.vars)) el.style.setProperty(name, value);
    el.replaceChildren(shot.clone);
  }, [shot]);
  // Пока копия открыта, на исходном месте не остаётся ни текста, ни подложки: иначе под размытием
  // виден второй пузырь. visibility не меняет раскладку, поэтому лента не дёргается.
  useLayoutEffect(() => {
    const { row } = shot;
    const prev = row.style.visibility;
    row.style.visibility = 'hidden';
    return () => { row.style.visibility = prev; };
  }, [shot]);
  // Где встаёт колонка «сообщение + меню»: на месте сообщения в ленте, но так, чтобы меню поместилось под ним
  // (приподнимаем); не помещаются вместе даже от верхнего края — сообщение подрезаем, а меню показываем целиком.
  const [top, setTop] = useState(shot.rect.top);
  const [shotLimit, setShotLimit] = useState<number | null>(null);
  useLayoutEffect(() => {
    const col = column.current;
    if (!col || closing) return;
    const box = visibleBox();
    // Высота меню и сообщения — до подрезки: scrollHeight не зависит от max-height.
    const menuH = menuRow.current ? menuRow.current.offsetHeight + GAP : 0;
    const natural = shotEl.current?.scrollHeight ?? 0;
    const available = Math.max(120, box.bottom - box.top - 2 * MARGIN - menuH);
    const limit = natural > available ? available : null;
    setShotLimit(limit);
    const h = Math.min(natural, available) + menuH;
    const fits = box.top + MARGIN + h + MARGIN <= box.bottom;
    setTop(fits ? Math.max(box.top + MARGIN, Math.min(shot.rect.top, box.bottom - MARGIN - h)) : box.top + MARGIN);
  }, [shot, closing, children]);
  const root = document.querySelector<HTMLElement>('.nx') || document.body;
  const interactive = Boolean(children) && !closing;
  // Нажатие считаем по pointer-событиям, а не только по click: на телефоне
  // прокручиваемый слой иногда съедает click, и меню «не закрывается».
  const tap = useRef<{ x: number; y: number; id: number } | null>(null);
  return createPortal(
    <div className="cxm-focus" data-closing={closing ? 'true' : undefined} data-interactive={interactive || undefined}>
      <div className="cxm-focus-scrim" aria-hidden="true" />
      <div
        ref={scroller}
        className="cxm-focus-scroll"
        onPointerDown={(e) => {
          if (!interactive) return;
          if ((e.target as HTMLElement).closest('.cxm-focus-menu')) { tap.current = null; return; }
          tap.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
        }}
        onPointerUp={(e) => {
          const t = tap.current;
          tap.current = null;
          if (!interactive || !t || t.id !== e.pointerId) return;
          if (Math.hypot(e.clientX - t.x, e.clientY - t.y) > 10) return;
          onClose?.();
        }}
        onPointerCancel={() => { tap.current = null; }}
        // Нажатие мимо меню — закрыть (как раньше нажатие мимо меню).
        onClick={(e) => { if (interactive && !(e.target as HTMLElement).closest('.cxm-focus-menu')) onClose?.(); }}
      >
        <div ref={column} className="cxm-focus-column" style={{ paddingTop: closing ? shot.rect.top : top }}>
          <div
            ref={shotEl}
            className="cxm-focus-shot"
            data-clamped={shotLimit ? 'true' : undefined}
            style={{ marginLeft: shot.rect.left, width: shot.rect.width, maxHeight: shotLimit ?? undefined }}
            aria-hidden="true"
          >
            <div ref={host} className="cxm-focus-lift" style={{ transformOrigin: shot.mine ? 'right center' : 'left center' }} />
          </div>
          {interactive && (
            <div ref={menuRow} className="cxm-focus-menu-row" data-mine={shot.mine || undefined}
              style={shot.mine ? { paddingRight: Math.max(MARGIN, window.innerWidth - shot.bubble.right) } : { paddingLeft: Math.max(MARGIN, shot.bubble.left) }}>
              {children}
            </div>
          )}
        </div>
      </div>
    </div>,
    root,
  );
}
