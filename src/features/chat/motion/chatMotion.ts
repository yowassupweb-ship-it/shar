import SharChatMotion, { type Box } from './sharChatMotion';

/** Единый вход в анимации чата (модуль «Шар · Капля»). */
export const motion = SharChatMotion;

type SendOrigin = { box: Box; at: number };
const sendOrigins = new Map<string, SendOrigin>();

/** Запомнить кнопку отправки до очистки поля: из неё вытекает своё сообщение. */
export function captureSendOrigin(chatId: string, el: Element | null): void {
  if (!el) return;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return;
  sendOrigins.set(chatId, { box: { left: r.left, top: r.top, width: r.width, height: r.height }, at: performance.now() });
}

/** Забрать точку отправки для нового своего сообщения (один раз, не старше 2 секунд). */
export function takeSendOrigin(chatId: string): Box | null {
  const cur = sendOrigins.get(chatId);
  if (!cur) return null;
  sendOrigins.delete(chatId);
  return performance.now() - cur.at < 2000 ? cur.box : null;
}

/** Реальный цвет фона элемента для SVG-заливки перелёта (прозрачный — запасной). */
export function computedBg(el: Element | null | undefined, fallback: string): string {
  if (!el) return fallback;
  const bg = getComputedStyle(el).backgroundColor;
  return bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent' ? bg : fallback;
}

/** Дождаться элемента в DOM после обновления состояния (несколько кадров), затем вернуть его или null. */
export function waitFor<T>(find: () => T | null, cb: (found: T | null) => void, tries = 12): void {
  let left = tries;
  const step = () => {
    const found = find();
    if (found || left <= 0) cb(found);
    else {
      left -= 1;
      requestAnimationFrame(step);
    }
  };
  requestAnimationFrame(step);
}

/** Снятая капсула реакции на миг остаётся на месте и стягивается к значку (169 мс). */
export function spawnReactionGhost(el: HTMLElement): void {
  if (!motion.canMove()) return;
  const rect = el.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return;
  const ghost = el.cloneNode(true) as HTMLElement;
  ghost.removeAttribute('data-reaction');
  ghost.removeAttribute('data-mine');
  ghost.removeAttribute('data-enter');
  ghost.classList.add('cxm-reaction-leaving');
  ghost.setAttribute('aria-hidden', 'true');
  Object.assign(ghost.style, {
    position: 'fixed', left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`,
    margin: '0', zIndex: '2147483500', pointerEvents: 'none', transformOrigin: 'left center',
  });
  (document.querySelector('.nx') || document.body).append(ghost);
  window.setTimeout(() => ghost.remove(), 200);
}
