import { useEffect, useRef } from 'react';
import './genDots.css';

/** Анимация работает, пока видна. При уменьшенном движении остаётся один кадр. */
export function GenDots({ label = 'Создаю изображение', compact = false, chat = false }: { label?: string; compact?: boolean; chat?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const step = compact ? 11 : 14;
    let accent = '';
    let second = '';
    let frame = 0;
    let last = 0;
    let w = 0;
    let h = 0;
    let visible = false;
    let dots: Array<{ x: number; y: number; seed: number; ring: number; diagonal: number; second: boolean }> = [];

    function palette() {
      const css = getComputedStyle(canvas!);
      accent = css.getPropertyValue('--accent-color').trim() || '#3b82f6';
      second = css.getPropertyValue('--gen-second').trim() || accent;
    }

    function draw(now: number) {
      if (!ctx || !w || !h) return;
      const t = now / 1000;
      ctx.clearRect(0, 0, w, h);
      for (const dot of dots) {
        const ring = Math.sin(dot.ring - t * 2.4);
        const diag = Math.sin(dot.diagonal + t * 1.3);
        const flick = Math.sin(t * 3 + dot.seed * 5);
        const v = Math.max(0, ring * 0.55 + diag * 0.35 + flick * 0.1 + 0.25);
        ctx.globalAlpha = 0.12 + Math.min(1, v) * 0.85;
        ctx.fillStyle = dot.second ? second : accent;
        ctx.beginPath();
        ctx.arc(dot.x, dot.y, 0.7 + v * 1.9, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    function tick(now: number) {
      if (now - last >= 1000 / 30 - 1) {
        last = now;
        draw(now);
      }
      frame = requestAnimationFrame(tick);
    }

    function sync() {
      cancelAnimationFrame(frame);
      frame = 0;
      if (!visible || document.hidden) return;
      palette();
      draw(0);
      if (!reduced.matches) frame = requestAnimationFrame(tick);
    }

    const layout = new ResizeObserver(([entry]) => {
      ({ width: w, height: h } = entry.contentRect);
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      dots = [];
      for (let y = step / 2; y < h; y += step) {
        for (let x = step / 2; x < w; x += step) {
          const seed = Math.random() * Math.PI * 2;
          dots.push({ x: x + (Math.random() - 0.5) * 3, y: y + (Math.random() - 0.5) * 3, seed,
            ring: Math.hypot(x - w / 2, y - h / 2) / 22, diagonal: (x + y) / 60 + seed * 0.4, second: Math.random() > 0.72 });
        }
      }
      if (visible && !document.hidden) draw(reduced.matches ? 0 : performance.now());
    });
    const visibility = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); });
    layout.observe(canvas);
    visibility.observe(canvas);
    document.addEventListener('visibilitychange', sync);
    reduced.addEventListener('change', sync);
    return () => {
      cancelAnimationFrame(frame);
      layout.disconnect();
      visibility.disconnect();
      document.removeEventListener('visibilitychange', sync);
      reduced.removeEventListener('change', sync);
    };
  }, [compact]);

  return (
    <div className="nst-dots" data-compact={compact || undefined} data-chat={chat || undefined}
      role={chat ? undefined : 'status'} aria-hidden={chat || undefined}>
      <canvas ref={ref} aria-hidden="true" />
      {label && <span className="nst-dots-label">{label}</span>}
    </div>
  );
}
