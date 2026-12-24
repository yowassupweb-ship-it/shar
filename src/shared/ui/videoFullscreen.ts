import { pose, reduced } from '@/shared/motion/sharMotion';

// Рамка остаётся в сообщении (или в листе). Между ней и экраном движется
// само видео. Масштаб одинаков по обеим осям даже при переходе из 9:16 в 16:9.
function videoMotion(el: HTMLElement, video: HTMLVideoElement) {
  const anchor = el.parentElement!;
  let frame = 0;
  let amount = 0;
  let dim = 0;
  let controls = 0;

  function reset() {
    cancelAnimationFrame(frame);
    el.style.removeProperty('clip-path');
    el.style.removeProperty('--shv-dim');
    el.style.removeProperty('--shv-controls');
    video.style.removeProperty('transform');
    delete el.dataset.moving;
  }

  function move(open: boolean, finish?: () => void) {
    cancelAnimationFrame(frame);
    const start = performance.now();
    const from = amount;
    const shade = dim;
    const ui = controls;
    const duration = open ? 386 : 212;
    const instant = reduced() || !anchor.offsetWidth;
    el.dataset.moving = open ? 'in' : 'out';
    const draw = (now: number) => {
      const t = instant ? duration : Math.max(0, now - start);
      if (t >= duration) {
        amount = dim = controls = open ? 1 : 0;
        if (open) reset();
        finish?.();
        return;
      }

      // При смене режима окна Electron меняет и размер, и положение ленты.
      const box = anchor.getBoundingClientRect();
      const { width, height } = el.getBoundingClientRect();
      const p = pose(t, open);
      const mix = (a: number, x: number) => open ? a + (1 - a) * x : a * x;
      amount = mix(from, Math.min(1, (p.w + p.h) / 2));
      dim = mix(shade, p.dim);
      controls = mix(ui, p.layer);
      const k = 1 - amount;
      const ratio = video.videoWidth / video.videoHeight || box.width / box.height;
      const scale = Math.min(box.width / ratio, box.height) / Math.min(width / ratio, height);
      const x = (box.left + (box.width - width) / 2) * k;
      const y = (box.top + (box.height - height) / 2) * k;
      video.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${1 + (scale - 1) * k})`;
      el.style.clipPath = `inset(${box.top * k}px ${(width - box.right) * k}px ${(height - box.bottom) * k}px ${box.left * k}px round ${16 * k}px)`;
      el.style.setProperty('--shv-dim', String(dim));
      el.style.setProperty('--shv-controls', String(controls));
      frame = requestAnimationFrame(draw);
    };
    draw(start);
  }

  return { move, reset };
}

export function videoFullscreen(el: HTMLElement, video: HTMLVideoElement, onChange: (full: boolean) => void) {
  const motion = videoMotion(el, video);
  const desktop = window.sharDesktop?.windowControls?.setFullScreen;
  let expanded = false;
  let pending = false;
  const overlay = () => el.hasAttribute('popover');

  function showOverlay() {
    if (overlay()) return;
    el.setAttribute('popover', 'manual');
    try { el.showPopover(); }
    catch (error) { el.removeAttribute('popover'); throw error; }
  }

  function restore() {
    motion.reset();
    if (overlay()) {
      if (el.matches(':popover-open')) el.hidePopover();
      el.removeAttribute('popover');
    }
    expanded = false;
    onChange(false);
  }

  function close() {
    if (!expanded) return;
    expanded = false;
    if (overlay()) void desktop?.(false).catch(() => undefined);
    motion.move(false, () => {
      if (document.fullscreenElement === el) void document.exitFullscreen().catch(restore);
      else restore();
    });
  }

  async function toggle() {
    if (pending) return;
    if (expanded) { close(); return; }
    pending = true;
    try {
      if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
      // В окне Shar OS без рамки HTML-fullscreen может зависнуть. Используем
      // существующее управление окном и верхний слой поверх обрезающих контейнеров.
      if (!window.sharDesktop && document.fullscreenElement !== el && !overlay()) {
        const ios = video as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
        if (el.requestFullscreen) await el.requestFullscreen().catch(() => undefined);
        else if (ios.webkitEnterFullscreen) { ios.webkitEnterFullscreen(); return; }
      }
      if (!el.isConnected) return;
      if (document.fullscreenElement !== el) {
        showOverlay();
        void desktop?.(true).catch(() => undefined);
      }
      expanded = true;
      onChange(true);
      motion.move(true);
      el.focus({ preventScroll: true });
    } finally { pending = false; }
  }

  function sync() {
    if (document.fullscreenElement === el || overlay()) return;
    // Браузер может обработать Esc сам, без keydown на странице.
    if (expanded && !reduced()) {
      try { showOverlay(); }
      catch { restore(); return; }
      close();
    } else restore();
  }
  el.addEventListener('fullscreenchange', sync);
  function destroy() {
    el.removeEventListener('fullscreenchange', sync);
    motion.reset();
    if (expanded && overlay()) void desktop?.(false).catch(() => undefined);
  }
  return { toggle, close, destroy };
}
