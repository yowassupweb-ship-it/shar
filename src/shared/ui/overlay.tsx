import {
  useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { X } from 'lucide-react';
import { visibleBox } from '@/shared/platform/viewport';
import { LAYOUT_QUERY } from '@/shared/layout/policy';
import { SearchField } from './SearchField';
import SharMotion, { takeLastMotionTrigger, type MotionDialog } from '@/shared/motion/sharMotion';

/**
 * Оверлеи нового шара: меню, диалог подтверждения, лист.
 *
 * Все рисуются в портале внутри корня `.nx` — так они получают токены темы,
 * а не висят в body без них. Esc и клик мимо закрывают, фокус возвращается
 * туда, откуда оверлей открыли.
 */

export function overlayRoot(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  return document.querySelector<HTMLElement>('.nx') || document.body;
}

function useRestoreFocus() {
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    return () => { prev?.focus?.({ preventScroll: true }); };
  }, []);
}

const escapeHandlers: Array<() => void> = [];

export function useEscape(onClose: () => void, disabled = false) {
  const close = useEffectEvent(onClose);
  useEffect(() => {
    if (disabled) return;
    const dismiss = () => close();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || escapeHandlers.at(-1) !== dismiss) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      dismiss();
    };
    escapeHandlers.push(dismiss);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      escapeHandlers.splice(escapeHandlers.indexOf(dismiss), 1);
    };
  }, [disabled]);
}

/** Закрытие по затемнению: только если и нажали, и отпустили на нём самом.
 *  По pointerdown закрывать нельзя — следующий click попал бы в то, что под ним. */
function scrimDismiss(onClose: () => void) {
  let downOnScrim = false;
  return {
    onPointerDown: (e: React.PointerEvent) => { downOnScrim = e.target === e.currentTarget; },
    onClick: (e: React.MouseEvent) => { if (downOnScrim && e.target === e.currentTarget) onClose(); },
  };
}

// ── Меню ────────────────────────────────────────────────────────────────────

export type MenuAnchor = { x: number; y: number } | { element: HTMLElement; align?: 'start' | 'end'; side?: 'below' | 'above'; compactBelow?: boolean };

/** Меню у точки (контекстное) или у кнопки. Пункты — `.nx-menu-item`. */
export function Menu({ anchor, onClose, label, children, compact, minWidth, width, tall, search, flushRect, flushGap, panelClass, closing }: {
  anchor: MenuAnchor; onClose: () => void; label: string; children: ReactNode;
  /** Для группы панелей позиционируем общий контейнер. Каждая панель рисует свой фон и появление. */
  panelClass?: string;
  closing?: boolean;
  search?: { label: string; value: string; onChange: (value: string) => void };
  /** Высокое меню (календарь с временем): не режется на 440px, прокручивается только когда не влезает в окно. */
  tall?: boolean;
  /** Короткое меню — по ширине содержимого. */
  compact?: boolean;
  /** Не уже этой ширины (выпадающий список — не уже своей кнопки). */
  minWidth?: number;
  /** Строгая ширина: нужна, когда меню ставится впритык к другому окну. */
  width?: number;
  /** Прижать вплотную к другому окну: справа или слева, по доступному месту. */
  flushRect?: { left: number; right: number; top: number; bottom: number };
  flushGap?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const hasSearch = Boolean(search);
  const [style, setStyle] = useState<CSSProperties>({ visibility: 'hidden', top: 0, left: 0, ...(minWidth ? { minWidth } : {}), ...(width ? { width } : {}) });
  useRestoreFocus();
  useEscape(onClose, closing);

  // Позиция считается по реальному размеру меню и не выходит за экран.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Короткое меню: `max-content` недосчитывает пару пикселей на иконку и отступы, и пункт вылезал
    // за правый отступ — подсветка прижималась к краю. Считаем ширину сами: самый широкий пункт + поля.
    if (compact) {
      const cs = getComputedStyle(el);
      const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const widest = [...el.children].reduce((max, child) => Math.max(max, child.getBoundingClientRect().width), 0);
      // Вложенные группы и системный масштаб оставляют дробный остаток: небольшой запас
      // сохраняет последнюю букву пункта видимой, не растягивая короткое меню до 220 px.
      if (widest > 0) el.style.width = `${Math.ceil(widest + pad) + 9}px`;
    }
    const margin = 8;
    // У панели со своим появлением transform уже действует в первом кадре.
    // Позицию рассчитываем по окончательному размеру, до масштабирования.
    const { width, height } = panelClass
      ? { width: el.offsetWidth, height: el.offsetHeight }
      : el.getBoundingClientRect();
    // Видимая часть, а не окно: на телефоне низ окна закрыт клавиатурой.
    const box = visibleBox();
    const vw = box.width;
    const vh = box.bottom;
    // Меню впритык к другому окну: измеряем себя и встаём сбоку, зазор — 2px.
    if (flushRect) {
      const gap = flushGap ?? 2;
      let fx = flushRect.right + gap;
      let fy = flushRect.top;
      if (fx + width > vw - margin) {
        const left = flushRect.left - gap - width;
        if (left >= margin) fx = left;
        else {
          // Сбоку не помещается совсем — под первым окном, тоже впритык.
          fx = Math.max(margin, Math.min(flushRect.left, vw - margin - width));
          fy = flushRect.bottom + gap;
        }
      }
      fy = Math.max(margin, Math.min(fy, vh - margin - height));
      setStyle({
        top: Math.round(fy * (window.devicePixelRatio || 1)) / (window.devicePixelRatio || 1),
        left: Math.max(margin, Math.round(fx)),
        ...(minWidth ? { minWidth } : {}), ...(width ? { width } : {}),
        ['--origin' as string]: 'top left',
      });
      return;
    }
    // Сверху окно закрывает шапка Electron (и баннер PWA): меню у верхнего края уезжало под неё —
    // так у напоминания из чата терялись «Сегодня» и начало календаря.
    const root = getComputedStyle(document.documentElement);
    const chrome = (parseFloat(root.getPropertyValue('--electron-titlebar-height')) || 0) + (parseFloat(root.getPropertyValue('--pwa-banner-h')) || 0);
    const top = box.top + chrome + margin;
    // Целые физические пиксели не размывают текст меню при масштабе 125% или 150%.
    const dpr = window.devicePixelRatio || 1;
    const snap = (v: number) => Math.round(v * dpr) / dpr;
    let x: number;
    let y: number;
    let maxHeight: number | undefined;
    let origin = 'top left';
    if ('element' in anchor) {
      const r = anchor.element.getBoundingClientRect();
      x = anchor.align === 'end' ? r.right - width : r.left;
      const below = vh - margin - (r.bottom + 6);
      const aboveSpace = r.top - 6 - top;
      if (anchor.compactBelow) {
        const place = () => {
          const field = anchor.element.getBoundingClientRect();
          const visible = visibleBox();
          const roomBelow = visible.bottom - margin - (field.bottom + 6);
          const roomAbove = field.top - 6 - (visible.top + chrome + margin);
          // Под полем достаточно места для поиска и нескольких строк. Остальные строки прокручиваются внутри.
          const above = roomBelow < Math.min(height, 120) && roomAbove > roomBelow;
          const left = anchor.align === 'end' ? field.right - width : field.left;
          setStyle({
            ...(above ? { bottom: snap(window.innerHeight - field.top + 6) } : { top: snap(field.bottom + 6) }),
            left: snap(Math.max(margin, Math.min(left, visible.width - width - margin))),
            minWidth,
            width,
            maxHeight: Math.max(0, Math.min(288, Math.floor(above ? roomAbove : roomBelow))),
            ['--origin' as string]: `${above ? 'bottom' : 'top'} ${anchor.align === 'end' ? 'right' : 'left'}`,
          });
        };
        const followScroll = (event: Event) => {
          if (!(event.target instanceof Node) || !el.contains(event.target)) place();
        };
        const viewport = window.visualViewport;
        place();
        window.addEventListener('scroll', followScroll, true);
        window.addEventListener('resize', place);
        viewport?.addEventListener('resize', place);
        viewport?.addEventListener('scroll', place);
        return () => {
          window.removeEventListener('scroll', followScroll, true);
          window.removeEventListener('resize', place);
          viewport?.removeEventListener('resize', place);
          viewport?.removeEventListener('scroll', place);
        };
      }
      // Сторона, где меню помещается; не помещается нигде — где места больше, со своей прокруткой.
      const above = anchor.side === 'above'
        ? aboveSpace >= height || aboveSpace > below
        : height > below && aboveSpace > below;
      const room = above ? aboveSpace : below;
      // При открытой клавиатуре всё видимое окно порой ниже минимального размера меню.
      if (height > room) maxHeight = Math.max(0, Math.min(vh - top - margin, Math.max(160, room)));
      const h = Math.min(height, maxHeight ?? height);
      y = above ? r.top - 6 - h : r.bottom + 6;
      origin = `${above ? 'bottom' : 'top'} ${anchor.align === 'end' ? 'right' : 'left'}`;
    } else {
      x = anchor.x;
      y = anchor.y;
      if (x + width > vw - margin) { x -= width; origin = 'top right'; }
      if (y + height > vh - margin && (!panelClass || y - top > vh - margin - y)) {
        y -= height;
        origin = origin.replace('top', 'bottom');
      }
      if (panelClass) y += origin.startsWith('bottom') ? -5 : 5;
      if (height > vh - margin - top) maxHeight = vh - margin - top;
    }
    const h = Math.min(height, maxHeight ?? height);
    x = Math.max(margin, Math.min(x, vw - width - margin));
    y = Math.max(top, Math.min(y, vh - h - margin));
    setStyle({
      top: snap(y), left: snap(x), ...(minWidth ? { minWidth } : {}), ...(width ? { width } : {}), ['--origin' as string]: origin,
      ...(maxHeight !== undefined ? { maxHeight: Math.floor(maxHeight), overflowY: panelClass ? 'visible' : 'auto' } : {}),
    });
  }, [anchor, compact, minWidth, width, flushRect, flushGap, panelClass]);

  useLayoutEffect(() => {
    if (style.visibility !== 'hidden') {
      ref.current?.querySelector<HTMLElement>(hasSearch ? '.nx-menu-search input' : '.nx-menu-item:not(:disabled)')?.focus({ preventScroll: true });
    }
  }, [anchor, hasSearch, style.visibility, panelClass]);

  useEffect(() => {
    if (closing) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      // Нажатие на кнопку, открывшую меню, — её собственный клик закроет меню.
      // Иначе меню закрылось бы здесь и тут же открылось снова по клику.
      if ('element' in anchor && anchor.element.contains(target)) return;
      // Как меню macOS: клик мимо только закрывает меню и не срабатывает на том,
      // что под курсором (иначе закрытие меню заодно открывало бы чат).
      const swallow = (ev: MouseEvent) => { ev.stopPropagation(); ev.preventDefault(); };
      document.addEventListener('click', swallow, { capture: true, once: true });
      window.setTimeout(() => document.removeEventListener('click', swallow, { capture: true }), 400);
      onClose();
    };
    const onScroll = (e: Event) => {
      if (ref.current && e.target instanceof Node && ref.current.contains(e.target)) return;
      onClose();
    };
    document.addEventListener('pointerdown', onDown, true);
    if (!('element' in anchor && anchor.compactBelow)) {
      window.addEventListener('resize', onClose);
      window.addEventListener('scroll', onScroll, true);
    }
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [onClose, anchor, closing]);

  const typed = useRef({ prefix: '', at: 0 });
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.defaultPrevented) return;
    const inSearch = e.target instanceof HTMLInputElement;
    if (inSearch && e.key === 'Enter') {
      e.preventDefault();
      ref.current?.querySelector<HTMLButtonElement>('.nx-menu-item:not(:disabled)')?.click();
      return;
    }
    if (inSearch && (e.key === 'Home' || e.key === 'End')) return;
    // В обычном меню можно набрать начало названия. Одинаковая буква перебирает одноимённые пункты.
    if (!inSearch && !search && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1 && e.key.trim()
        && e.target instanceof HTMLElement && e.target.closest('.nx-menu-item')) {
      const items = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('.nx-menu-item:not(:disabled)') || []);
      const now = performance.now();
      const letter = e.key.toLowerCase();
      const prev = now - typed.current.at < 650 ? typed.current.prefix : '';
      const prefix = prev === letter ? letter : prev + letter;
      const start = items.findIndex((b) => b === document.activeElement) + (prefix.length === 1 ? 1 : 0);
      const ordered = [...items.slice(start), ...items.slice(0, start)];
      const match = (key: string) => ordered.find((b) => b.textContent?.trim().toLowerCase().startsWith(key));
      const target = match(prefix);
      typed.current = { prefix: target ? prefix : letter, at: now };
      e.preventDefault();
      e.stopPropagation();
      (target ?? match(letter))?.focus();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('.nx-menu-item:not(:disabled)') || []);
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'Home' ? 0
      : e.key === 'End' ? items.length - 1
        : e.key === 'ArrowDown' ? (i + 1) % items.length
          : i < 0 ? items.length - 1 : (i - 1 + items.length) % items.length;
    items[next].focus();
  };

  // Появление меню — «Отклик»: пружина, лёгкий подъём и поочерёдные строки.
  useLayoutEffect(() => {
    if (style.visibility === 'hidden' || panelClass) return undefined;
    const el = ref.current;
    if (!el) return undefined;
    el.hidden = true;
    const pop = SharMotion.popover(el);
    pop.show();
    return () => pop.destroy();
  }, [style.visibility, panelClass]);

  const root = overlayRoot();
  if (!root) return null;
  if (panelClass) {
    const origin = (style as CSSProperties & { '--origin'?: string })['--origin'];
    return createPortal(
      <div ref={ref} className={panelClass} style={style} role="group" aria-label={label}
        data-align={origin?.endsWith('right') ? 'end' : 'start'}
        data-side={origin?.startsWith('bottom') ? 'above' : 'below'}
        data-closing={closing || undefined} inert={closing} onKeyDown={onKeyDown}>
        {children}
      </div>, root,
    );
  }
  return createPortal(
    <div ref={ref} className="nx-menu" data-motion-popover="true" data-size={compact ? 'compact' : undefined} data-tall={tall ? 'true' : undefined} role={search ? 'dialog' : 'menu'} aria-label={label} style={style} onKeyDown={onKeyDown}>
      {search ? <>
        <div className="nx-menu-search">
          <SearchField placeholder={search.label} value={search.value} onChange={search.onChange} />
        </div>
        <div role="menu" aria-label={label}>{children}</div>
      </> : children}
    </div>,
    root,
  );
}

export function MenuItem({ icon, children, onSelect, tone, disabled, checked }: {
  icon?: ReactNode; children: ReactNode; onSelect: () => void; tone?: 'danger'; disabled?: boolean; checked?: boolean;
}) {
  return (
    <button type="button" role={checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={checked}
      className="nx-menu-item" data-tone={tone} disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={onSelect}>
      {icon}
      <span>{children}</span>
    </button>
  );
}

// ── Диалог подтверждения (вместо системного confirm) ───────────────────────

interface ConfirmRequest {
  title: string;
  text?: string;
  confirm: string;
  tone?: 'danger';
  resolve: (ok: boolean) => void;
}

const useConfirmStore = create<{ current: ConfirmRequest | null }>(() => ({ current: null }));

/** `if (await askConfirm({ title: 'Удалить чат?', confirm: 'Удалить', tone: 'danger' })) …` */
export function askConfirm(req: Omit<ConfirmRequest, 'resolve'>): Promise<boolean> {
  return new Promise((resolve) => {
    useConfirmStore.getState().current?.resolve(false);
    useConfirmStore.setState({ current: { ...req, resolve } });
  });
}

function ConfirmDialog({ req }: { req: ConfirmRequest }) {
  const close = useCallback((ok: boolean) => {
    useConfirmStore.setState({ current: null });
    req.resolve(ok);
  }, [req]);
  useRestoreFocus();
  useEscape(useCallback(() => close(false), [close]));
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { confirmRef.current?.focus(); }, []);

  return (
    <div className="nx-scrim" {...scrimDismiss(() => close(false))}>
      <div className="nx-dialog" role="alertdialog" aria-modal="true" aria-labelledby="nx-confirm-title">
        <h2 id="nx-confirm-title">{req.title}</h2>
        {req.text && <p>{req.text}</p>}
        <div className="nx-dialog-actions">
          <button type="button" className="nx-ghost" onClick={() => close(false)}>Отмена</button>
          <button ref={confirmRef} type="button" className="nx-primary" data-tone={req.tone} onClick={() => close(true)}>
            {req.confirm}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Монтируется один раз в корне экрана. */
export function OverlayHost() {
  const current = useConfirmStore((s) => s.current);
  const root = overlayRoot();
  if (!current || !root) return null;
  return createPortal(<ConfirmDialog req={current} />, root);
}

// ── Лист (выбор из списка, короткая форма) ──────────────────────────────────

/** На телефоне лист выезжает снизу; его можно смахнуть вниз за шапку. */
function swipeDownHandlers(onClose: () => void) {
  const d = { y: 0, dy: 0, on: false };
  const sheetOf = (e: React.SyntheticEvent) => (e.currentTarget as HTMLElement).closest<HTMLElement>('.nx-sheet');
  const onTouchStart = (e: React.TouchEvent) => {
    if (!window.matchMedia(LAYOUT_QUERY.compact).matches || (e.target as HTMLElement).closest('button, input')) return;
    Object.assign(d, { y: e.touches[0].clientY, dy: 0, on: true });
    const el = sheetOf(e);
    if (el) el.style.transition = 'none';
  };
  const onTouchMove = (e: React.TouchEvent) => {
    const el = sheetOf(e);
    if (!d.on || !el) return;
    d.dy = Math.max(0, e.touches[0].clientY - d.y);
    el.style.transform = `translateY(${d.dy}px)`;
  };
  const onTouchEnd = (e: React.TouchEvent) => {
    const el = sheetOf(e);
    if (!d.on || !el) return;
    d.on = false;
    el.style.transition = 'transform .24s cubic-bezier(.25, 1, .5, 1)';
    if (d.dy > Math.min(120, el.offsetHeight * 0.3)) {
      el.style.transform = 'translateY(100%)';
      window.setTimeout(onClose, 200);
    } else {
      el.style.transform = '';
    }
  };
  return { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel: onTouchEnd };
}

export function Sheet({ title, onClose, children, footer, busy, wide }: {
  title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; busy?: boolean; wide?: boolean;
}) {
  useRestoreFocus();
  const dlgRef = useRef<HTMLDialogElement>(null);
  const motionRef = useRef<MotionDialog | null>(null);
  const closingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Закрытие крестиком, Esc и кликом по фону — с обратным переходом окна в кнопку.
  const requestClose = useCallback(() => {
    const md = motionRef.current;
    if (!md || closingRef.current) return;
    closingRef.current = true;
    md.close('cancel');
  }, []);
  useEscape(requestClose);
  useLayoutEffect(() => {
    const el = dlgRef.current;
    if (!el) return undefined;
    const md = SharMotion.dialog(el, { onClosed: () => { onCloseRef.current(); } });
    motionRef.current = md;
    md.open(takeLastMotionTrigger());
    return () => {
      md.destroy();
      motionRef.current = null;
    };
  }, []);
  const root = overlayRoot();
  if (!root) return null;
  return createPortal(
    <div className="nx-scrim nx-sheet-scrim" data-kind="sheet" {...scrimDismiss(requestClose)}>
      <dialog
        ref={dlgRef}
        className={`sm-dialog nx-sheet-dialog${wide ? ' nx-sheet-dialog-wide' : ''}`}
        aria-label={title}
        aria-busy={busy || undefined}
      >
        <div data-sm-surface />
        <section data-sm-layer className={`nx-sheet nx-sheet-layer${wide ? ' nx-sheet-wide' : ''}`}>
          <header className="nx-sheet-head" {...swipeDownHandlers(requestClose)}>
            <h2>{title}</h2>
            <button type="button" className="nx-icon-btn" onClick={requestClose} aria-label="Закрыть">
              <X size={16} aria-hidden="true" />
            </button>
          </header>
          <div className="nx-sheet-body nx-scroll-y">{children}</div>
          {footer && <footer className="nx-sheet-foot">{footer}</footer>}
        </section>
      </dialog>
    </div>,
    root,
  );
}
