import { pose, reduced } from '@/shared/motion/sharMotion';

/**
 * Перетекание профиля из пилюли чата на весь экран (модуль «Шар · Отклик»):
 * поверхность раскрывается из области шапки пружиной, содержимое поднимается
 * следом; при закрытии так же стягивается обратно к пилюле.
 */

type Box = { left: number; top: number; width: number; height: number };
type Pose = ReturnType<typeof pose>;

const clamp = (x: number) => Math.max(0, Math.min(x, 1));
const mix = (a: number, b: number, x: number) => a + (b - a) * x;

export interface ProfileMorph {
  open(): void;
  close(): void;
  destroy(): void;
  readonly closing: boolean;
}

export function profileMorph(el: HTMLElement, origin: Element | null, onClosed: () => void): ProfileMorph {
  const body = el.querySelector<HTMLElement>(':scope > .cxp-body');
  const floats = Array.from(el.querySelectorAll<HTMLElement>(':scope > .cxf-float'));
  let originRect = origin?.getBoundingClientRect() ?? null;
  let geo = { dx: 0, dy: 0, w: 0.5, h: 0.1 };
  let radius = 22;
  let state: Pose = pose(212, false);
  let closing = false;
  let frame = 0;
  let now = 0;

  const measure = () => {
    const dest = el.getBoundingClientRect();
    if (origin && origin.isConnected) originRect = origin.getBoundingClientRect();
    const o: Box = originRect && originRect.width > 2 && originRect.height > 2
      ? originRect
      : { left: dest.left + dest.width / 2 - 90, top: dest.top + 8, width: 180, height: 44 };
    geo = {
      dx: o.left + o.width / 2 - dest.left - dest.width / 2,
      dy: o.top + o.height / 2 - dest.top - dest.height / 2,
      w: o.width / Math.max(1, dest.width),
      h: o.height / Math.max(1, dest.height),
    };
    radius = Math.min(28, o.height / 2);
  };

  const draw = (v: Pose) => {
    state = v;
    const sx = Math.max(0.02, mix(geo.w, 1, v.w));
    const sy = Math.max(0.02, mix(geo.h, 1, v.h));
    const r = mix(radius, 0, clamp(v.h));
    el.style.transformOrigin = '50% 50%';
    el.style.transform = `translate3d(${geo.dx * (1 - v.w)}px, ${geo.dy * (1 - v.h)}px, 0) scale(${sx}, ${sy})`;
    el.style.borderRadius = `${r / sx}px / ${r / sy}px`;
    el.style.opacity = String(v.alpha);
    if (body) {
      body.style.transform = `translate3d(${geo.dx * 0.22 * (1 - v.lift)}px, ${(geo.dy * 0.26 + 10) * (1 - v.lift)}px, 0)`;
      body.style.opacity = String(v.layer);
    }
    const floatOp = String(v.alpha * clamp((v.layer - 0.35) / 0.65));
    for (const f of floats) f.style.opacity = floatOp;
  };

  const clock = (duration: number, paint: (t: number) => void, finish?: () => void) => {
    if (reduced()) { paint(duration); finish?.(); return; }
    cancelAnimationFrame(frame);
    now = performance.now();
    let elapsed = 0;
    paint(0);
    const step = (t: number) => {
      elapsed += Math.max(0, t - now);
      now = t;
      paint(Math.min(elapsed, duration));
      if (elapsed < duration) frame = requestAnimationFrame(step);
      else { frame = 0; finish?.(); }
    };
    frame = requestAnimationFrame(step);
  };

  const drive = (opening: boolean) => {
    measure();
    const start = state;
    const end = opening ? 1 : 0;
    const factor = Math.max(0.42, Math.min(1, Math.sqrt(Math.abs(start.h - end)) + 0.10));
    const duration = opening ? 386 : 212;
    el.dataset.morphing = 'true';
    clock(duration * factor, (t) => {
      const v = pose(t / factor, opening);
      for (const k of Object.keys(v) as Array<keyof Pose>) {
        v[k] = mix(start[k], end, opening ? v[k] : 1 - v[k]);
      }
      draw(v);
    }, () => {
      if (!opening) {
        el.removeAttribute('data-morphing');
        onClosed();
      }
    });
  };

  return {
    open() {
      if (closing) return;
      el.dataset.morphing = 'true';
      drive(true);
    },
    close() {
      if (closing) return;
      closing = true;
      drive(false);
    },
    destroy() {
      cancelAnimationFrame(frame);
      el.removeAttribute('data-morphing');
      for (const prop of ['transform', 'transform-origin', 'border-radius', 'opacity']) el.style.removeProperty(prop);
      if (body) for (const prop of ['transform', 'opacity']) body.style.removeProperty(prop);
      for (const f of floats) f.style.removeProperty('opacity');
    },
    get closing() { return closing; },
  };
}
