import './sharMotion.css';

/**
 * Шар · Отклик — анимации интерфейса (модуль 6.3 Astra, перенесён в TypeScript):
 * нажим кнопок, выпадающие меню и окна, раскрывающиеся из нажатой кнопки.
 * Время в миллисекундах. При prefers-reduced-motion переходы завершаются сразу.
 */

export type Stop = () => void;
export type Box = { left: number; top: number; width: number; height: number };
export type MotionSpeed = () => number;

export interface MotionOptions { speed?: MotionSpeed }
export interface MotionDialogOptions extends MotionOptions { onClosed?: (value: string) => void }
export interface MotionPressOptions extends MotionOptions { amount?: number }
export interface MotionDialog {
  open(source: HTMLElement | Box | null, icon?: HTMLElement | null): void;
  close(value?: string): void;
  readonly opening: boolean;
  destroy(): void;
}
export interface MotionPopover {
  show(): void;
  hide(): void;
  toggle(): void;
  destroy(): void;
}

const clamp = (x: number) => Math.max(0, Math.min(x, 1));
const mix = (a: number, b: number, x: number) => a + (b - a) * x;
const phase = (t: number, a: number, b: number) => clamp((t - a) / (b - a));
const ease = (t: number, a: number, b: number) => {
  const x = phase(t, a, b);
  return x * x * (3 - 2 * x);
};
function spring(t: number, d: number) {
  const u = clamp(t / d);
  return u === 1 ? 1 : 1 - Math.exp(-7.3 * u) * (Math.cos(6.1 * u) + (7.3 / 6.1) * Math.sin(6.1 * u));
}

export function pose(t: number, opening = true): Record<'w' | 'h' | 'alpha' | 'icon' | 'layer' | 'lift' | 'dim', number> {
  const w = opening ? spring(t, 354) : 1 - ease(t, 12, 207);
  const h = opening ? spring(Math.max(0, t - 19), 367) : 1 - ease(t, 0, 193);
  return {
    w, h,
    icon: opening ? spring(t, 384) : 1 - ease(t, 0, 199),
    dim: opening ? ease(t, 0, 195) : 1 - ease(t, 0, 211),
    alpha: opening ? ease(t, 0, 53) : 1 - ease(t, 173, 212),
    layer: opening ? ease(t, 104, 224) : 1 - ease(t, 0, 78),
    lift: opening ? spring(Math.max(0, t - 57), 324) : 1 - ease(t, 0, 140),
  };
}

export const reduced = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

type Runner = { frame?: number };
const stop = (ref: Runner) => { if (ref.frame) cancelAnimationFrame(ref.frame); ref.frame = 0; };
function clock(ref: Runner, d: number, paint: (t: number) => void, finish?: () => void, speed: MotionSpeed = () => 1) {
  stop(ref);
  if (reduced()) { paint(d); finish?.(); return; }
  let now = performance.now();
  let elapsed = 0;
  paint(0);
  ref.frame = requestAnimationFrame(function step(t) {
    elapsed += Math.max(0, t - now) * Math.max(0.05, speed());
    now = t;
    paint(Math.min(elapsed, d));
    if (elapsed < d) ref.frame = requestAnimationFrame(step);
    else { ref.frame = 0; finish?.(); }
  });
}

const isBox = (v: unknown): v is Box => Boolean(v && typeof v === 'object' && !('getBoundingClientRect' in (v as object)));

/* ── Окно: раскрывается из кнопки/иконки и возвращается в неё ─────────────── */
export function dialog(el: HTMLDialogElement, { speed = () => 1, onClosed }: MotionDialogOptions = {}): MotionDialog {
  const panel = el.querySelector<HTMLElement>('[data-sm-surface]');
  const body = el.querySelector<HTMLElement>('[data-sm-layer]');
  const icon = el.querySelector<HTMLElement>('[data-sm-hero]');
  if (!panel || !body) throw Error('Missing data-sm-surface or data-sm-layer');
  let origin: HTMLElement | Box | null = null;
  let src: HTMLElement | null = null;
  let state = pose(212, false);
  const runner: Runner = {};
  let target = false;
  let delivered = '';
  const scrim = el.closest<HTMLElement>('.nx-scrim');
  let geo = { dx: 0, dy: 0, w: 0.5, h: 0.12, ix: 0, iy: 0, ratio: 0.8 };

  const measure = () => {
    const dest = el.getBoundingClientRect();
    const originRect = origin ? (isBox(origin) ? origin : origin.isConnected ? origin.getBoundingClientRect() : null) : null;
    const source = originRect && originRect.width && originRect.height
      ? originRect
      : { left: dest.left + 0.25 * dest.width, top: dest.top + 0.5 * dest.height - 18, width: dest.width * 0.5, height: 36 };
    const b = src?.isConnected ? src.getBoundingClientRect() : source;
    geo = {
      dx: source.left + source.width / 2 - dest.left - dest.width / 2,
      dy: source.top + source.height / 2 - dest.top - dest.height / 2,
      w: source.width / dest.width, h: source.height / dest.height,
      ix: icon ? b.left + b.width / 2 - dest.left - icon.offsetLeft - icon.offsetWidth / 2 : 0,
      iy: icon ? b.top + b.height / 2 - dest.top - icon.offsetTop - icon.offsetHeight / 2 : 0,
      ratio: icon ? Math.min(1, b.width / Math.max(1, icon.offsetWidth)) : 0.8,
    };
  };

  function draw(v: typeof state) {
    state = v;
    const g = geo;
    const sx = Math.max(0.02, mix(g.w, 1, v.w));
    const sy = Math.max(0.02, mix(g.h, 1, v.h));
    (scrim ?? el).style.setProperty('--sm-dim', v.dim.toFixed(4));
    panel!.style.transform = 'translate3d(' + g.dx * (1 - v.w) + 'px,' + g.dy * (1 - v.h) + 'px,0) scale(' + sx + ',' + sy + ')';
    panel!.style.borderRadius = (mix(14, 22, v.h) / sx) + 'px / ' + (mix(14, 22, v.h) / sy) + 'px';
    panel!.style.opacity = String(v.alpha);
    body!.style.transform = 'translate3d(' + g.dx * 0.32 * (1 - v.lift) + 'px,' + (g.dy * 0.38 + 9) * (1 - v.lift) + 'px,0)';
    body!.style.opacity = String(v.layer);
    if (icon) {
      icon.style.transform = 'translate3d(' + g.ix * (1 - v.icon) + 'px,' + g.iy * (1 - v.icon) + 'px,0) scale(' + mix(g.ratio, 1, v.icon) + ')';
      icon.style.opacity = String(v.alpha);
    }
  }

  function drive(open: boolean) {
    const start = state;
    target = open;
    const end = open ? 1 : 0;
    const factor = Math.max(0.42, Math.min(1, Math.sqrt(Math.abs(start.h - end)) + 0.10));
    const duration = open ? 386 : 212;
    clock(runner, duration * factor, (t) => {
      const v = pose(t / factor, open);
      const startRec = start as unknown as Record<string, number>;
      const vRec = v as unknown as Record<string, number>;
      for (const k of Object.keys(vRec)) vRec[k] = mix(startRec[k], end, open ? vRec[k] : 1 - vRec[k]);
      draw(v);
    }, () => {
      if (!open && el.open) {
        el.close(delivered);
        onClosed?.(delivered);
      }
    }, speed);
  }

  function open(trigger: HTMLElement | Box | null, hero?: HTMLElement | null) {
    if (el.open && target) return;
    if (!el.open) {
      origin = trigger;
      src = hero ?? null;
      state = pose(212, false);
      delivered = '';
      el.show();
      el.focus({ preventScroll: true });
    }
    measure();
    drive(true);
  }
  function close(value = 'cancel') {
    if (!el.open || !target) return;
    delivered = value;
    measure();
    drive(false);
  }

  const ac = new AbortController();
  const o = { signal: ac.signal };
  el.addEventListener('cancel', (e) => { e.preventDefault(); close(); }, o);
  el.addEventListener('click', (e) => {
    const targetNode = e.target as HTMLElement;
    if (targetNode.closest('[data-sm-close]')) close();
    if (e.target !== el) return;
    const b = el.getBoundingClientRect();
    if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) close();
  }, o);
  window.addEventListener('resize', () => { if (el.open) { measure(); draw(state); } }, o);
  return {
    open, close,
    get opening() { return target; },
    destroy() { stop(runner); ac.abort(); if (el.open) el.close(); },
  };
}

/* ── Нажим кнопки: 73 мс вниз, 286 мс пружиной обратно ───────────────────── */
export function press(el: HTMLElement, { speed = () => 1, amount = 0.04 }: MotionPressOptions = {}): Stop {
  const ac = new AbortController();
  const o = { signal: ac.signal };
  const run: Runner = {};
  let f = 0;
  let held = false;
  function to(pressed: boolean) {
    if (pressed === held || (el as HTMLButtonElement).disabled && pressed) return;
    held = pressed;
    const from = f;
    clock(run, pressed ? 73 : 286, (t) => {
      f = pressed ? mix(from, 1, 1 - (1 - clamp(t / 73)) ** 3) : mix(from, 0, spring(t, 286));
      el.style.scale = String(1 - amount * f);
    }, () => { if (!pressed) el.style.removeProperty('scale'); }, speed);
  }
  const release = () => to(false);
  el.addEventListener('pointerdown', (e) => {
    if (e.button === 0 && e.isPrimary && !reduced()) to(true);
  }, o);
  // Отпускание слушаем на window: без захвата указателя (на iOS он мешал
  // фокусу поля ввода — клавиатура закрывалась при отправке).
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) el.addEventListener(type, release, o);
  window.addEventListener('pointerup', release, o);
  window.addEventListener('pointercancel', release, o);
  el.addEventListener('keydown', (e) => { if (!e.repeat && !reduced() && ['Enter', ' '].includes(e.key)) to(true); }, o);
  el.addEventListener('keyup', release, o);
  return () => { stop(run); ac.abort(); el.style.removeProperty('scale'); };
}

/* ── Выпадающее меню: пружинное появление и поочерёдные строки ───────────── */
export function popover(el: HTMLElement, { speed = () => 1 }: MotionOptions = {}): MotionPopover {
  const runner: Runner = {};
  let f = el.hidden ? 0 : 1;
  let open = Boolean(f);
  function set(next: boolean) {
    const from = f;
    open = Boolean(next);
    el.hidden = false;
    el.inert = !open;
    el.style.transformOrigin = 'top center';
    clock(runner, open ? 277 : 123, (t) => {
      f = mix(from, open ? 1 : 0, open ? spring(t, 277) : ease(t, 0, 123));
      el.style.transform = 'translateY(' + (-6 * (1 - f)) + 'px) scale(' + (1 - 0.065 * (1 - f)) + ',' + (1 - 0.15 * (1 - f)) + ')';
      el.style.opacity = String(clamp(1.55 * f));
      Array.from(el.children).forEach((row, i) => {
        const node = row as HTMLElement;
        const progress = open ? mix(from, 1, ease(t, Math.min(100, i * 18), 163 + Math.min(i * 18, 100))) : 1;
        node.style.opacity = String(progress);
        node.style.translate = '0 ' + (-4 * (1 - progress)) + 'px';
      });
    }, () => { el.hidden = !open; }, speed);
  }
  return {
    show: () => set(true),
    hide: () => set(false),
    toggle: () => set(!open),
    destroy() {
      stop(runner);
      el.inert = false;
      el.hidden = !open;
      for (const prop of ['transform', 'opacity', 'transform-origin']) el.style.removeProperty(prop);
      for (const row of Array.from(el.children)) {
        const node = row as HTMLElement;
        node.style.removeProperty('opacity');
        node.style.removeProperty('translate');
      }
    },
  };
}

/* ── Последний нажатый элемент: из него раскрываются окна ────────────────── */
type Trigger = { el: HTMLElement; rect: Box; at: number };
let lastTrigger: Trigger | null = null;
let triggerInstalled = false;

function remember(el: HTMLElement | null) {
  if (!el) return;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return;
  lastTrigger = { el, rect: { left: r.left, top: r.top, width: r.width, height: r.height }, at: performance.now() };
}

/** Один раз вешает слушатели, которые запоминают кнопку/строку, открывшую окно. */
export function installMotionTrigger(): void {
  if (triggerInstalled || typeof document === 'undefined') return;
  triggerInstalled = true;
  document.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const el = (e.target as Element | null)?.closest?.<HTMLElement>('button, a, [role="button"], .nx-menu-item, .nx-row, .nx-tile, .nf-item');
    remember(el ?? null);
  }, true);
  document.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && document.activeElement instanceof HTMLElement) remember(document.activeElement);
  }, true);
}

/** Вернуть источник для раскрытия окна: живой элемент или его снятые координаты. */
export function takeLastMotionTrigger(): HTMLElement | Box | null {
  if (!lastTrigger) return null;
  const cur = lastTrigger;
  if (performance.now() - cur.at > 1500) { lastTrigger = null; return null; }
  lastTrigger = null;
  return cur.el.isConnected ? cur.el : cur.rect;
}

export const SharMotion = { pose, dialog, press, popover, reduced, installMotionTrigger, takeLastMotionTrigger };
export default SharMotion;
