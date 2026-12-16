/**
 * Шар · Капля — микроанимации чата.
 * Время в миллисекундах, координаты в CSS-пикселях.
 *
 * surface/neck рисуют геометрию SVG-пузыря и перемычки; pose.* дают фазы по времени;
 * enter/menu/fly/pulse — готовые эффекты для DOM-элементов реального чата.
 */

export type Stop = () => void;
export type Box = Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>;
export type Point = { x: number; y: number };

export interface EnterOptions {
  mine?: boolean;
  from?: Element | Box | null;
  content?: HTMLElement | null;
  meta?: HTMLElement | null;
  fill?: string;
  radius?: number;
}

export interface MenuOptions {
  opening?: boolean;
  origin?: string;
  items?: HTMLElement[];
  done?: () => void;
}

export interface FlyOptions {
  startFill?: string;
  fill?: string;
}

const clamp = (x: number) => Math.max(0, Math.min(x, 1));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const P = (t: number, a: number, b: number) => clamp((t - a) / (b - a));
const ease = (t: number, a: number, b: number) => {
  const u = P(t, a, b);
  return u * u * (3 - 2 * u);
};
const out = (t: number, a: number, b: number) => 1 - (1 - P(t, a, b)) ** 3;
export const spring = (t: number, d = 330, delay = 0) => {
  const u = P(t, delay, d + delay);
  if (u === 1) return 1;
  return 1 - Math.exp(-7.35 * u) * (Math.cos(6.7 * u) + (7.35 / 6.7) * Math.sin(6.7 * u));
};
const tau = 2 * Math.PI;
/* Контур поверхности. x и y — левый верхний угол, lead=1 — разворот вправо.
   Кромка под действием импульса уходит вперёд и возвращается к радиусу radius. */
const fmt = (n: number) => +n.toFixed(2);
const pt = (x: number, y: number) => fmt(x) + ' ' + fmt(y);

export function surface(x: number, y: number, w: number, h: number, radius = 18, force = 0, lead: 1 | -1 = 1): string {
  const r = Math.max(0, Math.min(w / 2, h / 2, radius));
  const m = Math.min(1, Math.max(-1, force));
  const f = m * Math.min(9, h * 0.2, w * 0.11, Math.max(0, w - h) * 0.16);
  const p = (u: number, v: number) => pt(lead < 0 ? x + w - u : x + u, y + v);
  const rr = r + Math.max(0, f) * 0.32;
  const k = 0.55228475;
  const b = w - rr;
  const tip = w + f * 0.42;
  const belly = w * 0.48;
  return (
    'M' + p(r, 0) + ' C' + p(r + (b - r) * 0.25, 0) + ' ' + p(belly, -f * 0.85) + ' ' + p(b, 0) +
    ' C' + p(w - r * (1 - k) + f * 0.38, f * 0.18) + ' ' + p(tip, r * (1 - k)) + ' ' + p(tip, r) +
    ' L' + p(tip, h - r) + ' C' + p(tip, h - r * (1 - k)) + ' ' + p(w - r * (1 - k) + f * 0.12, h) + ' ' + p(b, h) +
    ' C' + p(belly, h - f * 0.76) + ' ' + p(r + (b - r) * 0.26, h) + ' ' + p(r, h) +
    ' C' + p(r * (1 - k), h) + ' ' + p(0, h - r * (1 - k)) + ' ' + p(0, h - r) +
    ' L' + p(0, r) + ' C' + p(0, r * (1 - k)) + ' ' + p(r * (1 - k), 0) + ' ' + p(r, 0) + 'Z'
  );
}

/* Перемычка касается обеих окружностей по касательной. В момент разрыва
   две половины втягиваются каждая в свой круг. Вход — центры и радиусы. */
export function neck(ax: number, ay: number, ar: number, bx: number, by: number, br: number, release = 0): string {
  const d = Math.hypot(ax - bx, ay - by);
  if (d < 1 || release >= 1 || !ar || !br) return '';
  const ux = (bx - ax) / d;
  const uy = (by - ay) / d;
  const p = (u: number, v: number) => pt(ax + ux * u - uy * v, ay + uy * u + ux * v);
  const k = Math.min(1, d / (ar + br));
  const q = ease(release, 0, 0.78);
  const alpha = Math.PI / 2 - (0.28 + 0.45 * q) * k;
  const c = Math.cos(alpha);
  const s = Math.sin(alpha);
  const x = Math.min(d * 0.45, ar * c);
  const y = ar * s;
  const u = Math.max(d * 0.55, d - br * c);
  const v = br * s;
  const mid = x + ((u - x) * ar) / (ar + br);
  const z = Math.min(y, v) * (0.95 - 0.38 * k) * (1 - q);
  const retract = ease(release, 0.76, 1);
  function half(start: number, finish: number, top: number, dir: number) {
    const b = mix(finish, dir === 1 ? ar * 0.87 : d - br * 0.87, retract);
    const length = Math.abs(b - start);
    const h1 = length * 0.49 * dir;
    const h2 = length * 0.42 * dir;
    const ctl = Math.max(0.08, top - (Math.abs(h1) * c) / s);
    return (
      'M' + p(start, top) + ' C' + p(start + h1, ctl) + ' ' + p(b - h2, z) + ' ' + p(b, z) +
      ' L' + p(b, -z) + ' C' + p(b - h2, -z) + ' ' + p(start + h1, -ctl) + ' ' + p(start, -top) + 'Z'
    );
  }
  if (retract === 0) {
    const H = (mid - x) * 0.49;
    const I = (u - mid) * 0.49;
    const L = (mid - x) * 0.42;
    const R = (u - mid) * 0.42;
    const o = Math.max(0.08, y - (H * c) / s);
    const b = Math.max(0.08, v - (I * c) / s);
    return (
      'M' + p(x, y) + ' C' + p(x + H, o) + ' ' + p(mid - L, z) + ' ' + p(mid, z) +
      ' C' + p(mid + R, z) + ' ' + p(u - I, b) + ' ' + p(u, v) + ' L' + p(u, -v) +
      ' C' + p(u - I, -b) + ' ' + p(mid + R, -z) + ' ' + p(mid, -z) +
      ' C' + p(mid - L, -z) + ' ' + p(x + H, -o) + ' ' + p(x, -y) + 'Z'
    );
  }
  return half(x, mid, y, 1) + half(u, mid, v, -1);
}

/* Состояние отправки. Отсчёт начинается в момент подтверждения ввода. */
export function sendDrop(t: number, w: number, h = 38) {
  const rise = out(t, 0, 162);
  const spread = spring(t, 292, 15);
  const stretch = clamp(spring(t, 268, 18));
  const thaw = Math.sin(Math.PI * P(t, 15, 168));
  return {
    dx: 3 * (1 - rise), dy: 68 * (1 - rise),
    width: mix(39, w, spread), height: mix(39, h, stretch) - 4.5 * thaw,
    force: thaw - 0.21 * Math.sin(Math.PI * P(t, 168, 284)), release: ease(t, 53, 162),
  };
}

export function message(t: number, mine?: boolean) {
  const stretch = spring(t, mine ? 335 : 360);
  const pos = mine ? out(t, 0, 176) : spring(t, 308);
  return {
    grow: stretch, y: pos, fade: mine ? ease(t, 0, 45) : 1,
    label: mine ? ease(t, 76, 144) : ease(t, 36, 151),
    meta: ease(t, 108, 214), tail: spring(t, 208, 112),
    dots: 1 - ease(t, 0, 96), mark: spring(t, 235, 174),
  };
}

export function picker(t: number, opening = true) {
  const p = opening ? spring(t, 302) : 1 - ease(t, 0, 146);
  return { alpha: opening ? out(t, 0, 72) : 1 - ease(t, 104, 146), sx: 0.16 + 0.84 * p, sy: 0.58 + 0.42 * p, y: 9 * (1 - p) };
}

export function symbol(t: number, i: number, active = false) {
  const u = spring(t, 216, 12 + 13 * i);
  const hot = active ? 1 : 0;
  return { s: u * (1 + 0.22 * hot), y: 6 * (1 - u) - 4 * hot, opacity: out(t, 12 + 13 * i, 100 + 13 * i) };
}

const FLIGHT_MS = 232;

export function flight(t: number, x0: number, y0: number, x1: number, y1: number, dir: -1 | 1 = -1): Point & { angle: number; size: number; alpha: number; radius: number; lift: number; sink: number } {
  const q = P(t, 0, FLIGHT_MS);
  const z = ease(q, 0, 1);
  const bow = 4 * z * (1 - z);
  const bend = Math.min(45, Math.abs(y1 - y0) * 0.24 + Math.abs(x1 - x0) * 0.09 + 5);
  const x = mix(x0, x1, z) + dir * bend * bow;
  const y = mix(y0, y1, z) - Math.min(11, Math.abs(y1 - y0) * 0.14) * bow;
  return {
    x, y, angle: dir * 9 * Math.sin(q * tau), size: mix(26, 18, z) + 2.5 * bow,
    alpha: 1 - ease(t, 192, FLIGHT_MS), radius: mix(19, 12.5, z),
    // Даже при выборе из дальнего угла палитры перемычки остаются короткими.
    lift: Math.max(ease(t, 16, 112), ease(Math.hypot(x - x0, y - y0), 30, 58)),
    sink: Math.max(1 - ease(t, 128, 201), ease(Math.hypot(x - x1, y - y1), 24, 48)),
  };
}

export function reaction(t: number, adding = true) {
  const b = Math.sin(Math.PI * P(t, 0, 239));
  return {
    size: 1 + (adding ? 0.09 : -0.063) * b,
    icon: 1 + (adding ? 0.19 : -0.13) * Math.sin(Math.PI * P(t, 0, 213)),
    angle: (adding ? -8 : 7) * b, roll: out(t, 0, 203), fade: adding ? out(t, 0, 96) : 1 - ease(t, 0, 158), ring: P(t, 0, 370),
  };
}

export function typing(t: number, i: number) {
  return (0.5 + 0.5 * Math.cos((tau * (t - 93 * i)) / 860)) ** 2.5;
}

export const math = { mix, spring, ease, clamp, out, P };

export const pose = { sendDrop, message, picker, flight, typing, reaction, symbol };

export const canMove = () => typeof matchMedia !== 'function' || !matchMedia('(prefers-reduced-motion: reduce)').matches;

const lanes = new WeakMap<HTMLElement, () => void>();

function tween(el: HTMLElement, d: number, draw: (t: number) => void, finish: () => void = () => {}): Stop {
  lanes.get(el)?.();
  let frame = 0;
  let stopped = false;
  const start = performance.now();
  function end() {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(frame);
    lanes.delete(el);
    finish();
  }
  function tick(t: number) {
    if (stopped) return;
    if (!el.isConnected) { end(); return; }
    const dt = Math.max(0, Math.min(t - start, d));
    draw(dt);
    if (dt >= d) end(); else frame = requestAnimationFrame(tick);
  }
  if (!canMove()) { finish(); return () => {}; }
  lanes.set(el, end);
  tick(start);
  return end;
}

const styleBag = (el: HTMLElement, keys: string[]) => {
  const vals = keys.map((k) => [k, (el.style as unknown as Record<string, string>)[k]] as const);
  return () => {
    const bag = el.style as unknown as Record<string, string>;
    for (const [k, v] of vals) bag[k] = v;
  };
};

const center = (b: Box) => ({ x: b.left + b.width / 2, y: b.top + b.height / 2 });
const ns = 'http://www.w3.org/2000/svg';

function sheet(fixed: boolean) {
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  // Safari плохо рисует и клипает SVG-слой 1×1 px при overflow:visible — даём ему
  // реальный размер (для перелёта реакции — весь экран), чтобы путь не дёргался.
  svg.style.cssText = 'display:block;position:' + (fixed ? 'fixed' : 'absolute') + ';left:0;top:0;width:100%;height:100%;overflow:visible;pointer-events:none;z-index:' + (fixed ? '2147483599' : '-1') + (fixed ? ';will-change:opacity;' : '');
  function path(fill: string) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('fill', fill);
    svg.append(p);
    return p;
  }
  return { svg, path };
}

/** Появление сообщения: своё вытекает из кнопки отправки, входящее раскрывается на месте.
 *  Применяется к пузырю с однотонной заливкой; текст и время передаются отдельными узлами. */
export function enter(el: HTMLElement, { mine = false, from = null, content = null, meta = null, fill, radius = 18 }: EnterOptions = {}): Stop {
  lanes.get(el)?.();
  if (!canMove()) return () => {};
  const box = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  const w = box.width;
  const h = box.height;
  if (w < 2 || h < 2) return () => {};
  const src: Box | null = from
    ? (typeof (from as Element).getBoundingClientRect === 'function' ? (from as Element).getBoundingClientRect() : (from as Box))
    : null;
  const col = fill || style.backgroundColor;
  const restore = styleBag(el, ['isolation', 'position', 'overflow', 'backgroundColor', 'transition']);
  const text = content ? styleBag(content, ['opacity', 'transition']) : null;
  const clock = meta ? styleBag(meta, ['opacity', 'transition']) : null;
  if (style.position === 'static') el.style.position = 'relative';
  el.style.isolation = 'isolate';
  el.style.overflow = 'visible';
  el.style.transition = 'none';
  el.style.backgroundColor = 'transparent';
  const skin = sheet(false);
  const tie = skin.path(col);
  const path = skin.path(col);
  el.prepend(skin.svg);
  if (content) content.style.transition = 'none';
  if (meta) meta.style.transition = 'none';
  const entry = src ? center(src) : null;
  const tx = entry ? entry.x - box.left : w - 17;
  const ty = entry ? entry.y - box.top : h + 18;
  const rad = src ? Math.min(src.width, src.height) * 0.48 : 19.5;
  const near = !!src && Math.abs(tx - w) < 92 && Math.abs(ty - h) < 110;
  return tween(el, 365, (t) => {
    const m = message(t, mine);
    if (mine) {
      const g = sendDrop(t, w, h);
      const sw = g.width;
      const sh = g.height;
      const rise = 1 - out(t, 0, 162);
      const x = w - sw + (near ? (tx - w + 19.5) * rise : g.dx);
      const y = h - sh + (near ? (ty - h + 19.5) * rise : g.dy * 0.37);
      path.setAttribute('d', surface(x, y, sw, sh, radius, g.force, -1));
      if (near) tie.setAttribute('d', neck(tx, ty, rad, x + sw - 18, y + sh * 0.5, Math.min(sh * 0.5, 18.3), g.release));
    } else {
      const sw = mix(Math.min(58, w), w, spring(t, 372));
      const sh = mix(Math.min(36, h), h, spring(t, 289));
      const f = Math.sin(Math.PI * P(t, 0, 158)) - 0.26 * Math.sin(Math.PI * P(t, 158, 310));
      path.setAttribute('d', surface(0, h - sh, sw, sh, radius, f, 1));
    }
    if (content) content.style.opacity = String(m.label);
    if (meta) meta.style.opacity = String(m.meta);
  }, () => { skin.svg.remove(); restore(); text?.(); clock?.(); });
}

/** Появление панели реакций: пилюля раскрывается из края, значки всплывают по очереди. */
export function menu(el: HTMLElement, { opening = true, origin = 'left bottom', items = Array.from(el.children) as HTMLElement[], done }: MenuOptions = {}): Stop {
  lanes.get(el)?.();
  el.hidden = false;
  const restore = styleBag(el, ['opacity', 'transform', 'transformOrigin', 'transition', 'willChange']);
  const list = items as HTMLElement[];
  const saved = list.map((e) => styleBag(e, ['transform', 'opacity', 'transition']));
  const fromRight = origin.includes('right');
  // Вместо покадрового clip-path: path() (Safari его тяжело перерисовывает и он дёргается)
  // раскрываем пилюлю обычным transform: scale — это делает композитор браузера.
  el.style.transition = 'none';
  el.style.transformOrigin = fromRight ? 'right bottom' : 'left bottom';
  el.style.willChange = 'transform, opacity';
  list.forEach((e) => { e.style.transition = 'none'; e.style.willChange = 'transform, opacity'; });
  return tween(el, opening ? Math.max(306, 220 + Math.min(list.length, 9) * 13) : 146, (t) => {
    const k = picker(t, opening);
    el.style.opacity = String(k.alpha);
    el.style.transform = 'translate3d(0,' + k.y + 'px,0) scale(' + k.sx + ',' + k.sy + ')';
    list.forEach((v, i) => {
      const s = symbol(opening ? t : 1000, Math.min(8, fromRight ? list.length - 1 - i : i));
      v.style.opacity = opening ? String(s.opacity) : String(1 - ease(t, 0, 82));
      v.style.transform = 'translate3d(0,' + s.y + 'px,0) scale(' + s.s + ')';
    });
  }, () => { restore(); saved.forEach((f) => f()); el.hidden = !opening; done?.(); });
}

export function pulse(el: HTMLElement, add = true): Stop {
  lanes.get(el)?.();
  if (!canMove()) return () => {};
  if (typeof el.animate === 'function') {
    const frames = Array.from({ length: 13 }, (_, i) => {
      const p = i / 12;
      return { transform: 'scale(' + reaction(p * 258, add).size + ')', offset: p };
    });
    let anim: Animation | null = null;
    try { anim = el.animate(frames, { duration: 258, easing: 'linear' }); } catch { anim = null; }
    if (anim) {
      const stop = () => { lanes.delete(el); try { anim!.cancel(); } catch { /* уже завершена */ } };
      anim.onfinish = () => { if (lanes.get(el) === stop) lanes.delete(el); };
      lanes.set(el, stop);
      return stop;
    }
  }
  const restore = styleBag(el, ['transform']);
  return tween(el, 258, (t) => { const f = reaction(t, add); el.style.transform = 'scale(' + f.size + ')'; }, restore);
}

/** Одна капля до самого приземления. Капсула уже занимает своё место в строке,
 * но проявляется только тогда, когда летящий эмодзи передаёт ей изображение. */
export function fly(source: Box, chip: HTMLElement, { fill = '#334c75', startFill = '#373a4b' }: FlyOptions = {}): Stop {
  const icon = chip.querySelector<HTMLImageElement>('.cxm-reaction-emoji');
  if (!icon || !canMove()) return () => {};
  lanes.get(chip)?.();
  const origin = center(source);
  const target = icon.getBoundingClientRect();
  const side = center(target).x < origin.x ? -1 : 1;
  if (target.width < 2 || target.height < 2) return () => {};
  const skin = sheet(true);
  const pull = skin.path(startFill);
  const landing = skin.path(fill);
  const drop = document.createElementNS(ns, 'circle');
  drop.setAttribute('fill', startFill);
  const ink = document.createElementNS(ns, 'circle');
  ink.setAttribute('fill', fill);
  skin.svg.append(drop, ink);

  const ghost = icon.cloneNode(false) as HTMLImageElement;
  ghost.className = 'cxm-reaction-flight';
  ghost.setAttribute('aria-hidden', 'true');
  Object.assign(ghost.style, {
    position: 'fixed', display: 'block', zIndex: '2147483600', left: '0', top: '0',
    width: '26px', height: '26px', objectFit: 'contain', margin: '0', padding: '0', pointerEvents: 'none',
    transformOrigin: 'center', transition: 'none', willChange: 'transform',
  });
  document.body.append(skin.svg, ghost);
  const restore = styleBag(chip, ['opacity']);
  chip.dataset.flying = 'true';
  let landed = false;
  return tween(chip, FLIGHT_MS, (t) => {
    // Строка может сместиться после пересчёта высоты ленты и при прокрутке.
    const box = t === 0 ? target : icon.getBoundingClientRect();
    const end = center(box);
    const f = flight(t, origin.x, origin.y, end.x, end.y, side);
    pull.setAttribute('d', neck(origin.x, origin.y, 15, f.x, f.y, f.radius, f.lift));
    landing.setAttribute('d', neck(f.x, f.y, f.radius, end.x, end.y, 12, f.sink));
    for (const circle of [drop, ink]) {
      circle.setAttribute('cx', String(f.x));
      circle.setAttribute('cy', String(f.y));
      circle.setAttribute('r', String(f.radius));
    }
    ink.style.opacity = String(ease(t, 58, 204));
    skin.svg.style.opacity = String(f.alpha);
    const size = f.size + (box.width - 18) * ease(t, 130, FLIGHT_MS);
    ghost.style.transform = `translate3d(${f.x - 13}px,${f.y - 13}px,0) rotate(${f.angle}deg) scale(${size / 26})`;
    chip.style.opacity = String(1 - f.alpha);
    landed = t >= FLIGHT_MS;
  }, () => {
    ghost.remove();
    skin.svg.remove();
    delete chip.dataset.flying;
    restore();
    if (landed) pulse(chip);
  });
}

export const SharChatMotion = { enter, menu, pulse, fly, canMove, surface, neck, pose, math };
export default SharChatMotion;
