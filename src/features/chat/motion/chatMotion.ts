import type { MessageReactions } from '@/shared/types/chat';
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
function computedBg(el: Element | null | undefined, fallback: string): string {
  if (!el) return fallback;
  const bg = getComputedStyle(el).backgroundColor;
  return bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent' ? bg : fallback;
}

// Координаты нужны только на один локальный переход. Одинаковые сообщения
// в соседних колонках не должны перехватывать анимацию друг у друга.
const origins = new WeakMap<HTMLElement, { emoji: string; box: Box; fill: string; at: number }>();

export function prepareReaction(row: HTMLElement, emoji: string, source: HTMLElement | null): void {
  if (!motion.canMove()) return;
  const chip = row.querySelector<HTMLElement>(`.cxm-reaction[data-reaction="${CSS.escape(emoji)}"]`);
  if (chip) {
    if (chip.dataset.mine && !chip.querySelector('.cxm-reaction-count')) spawnReactionGhost(chip);
    return;
  }
  if (!source) return;
  const box = (source.querySelector('img') ?? source).getBoundingClientRect();
  if (box.width < 2 || box.height < 2) return;
  const fill = computedBg(source.closest('.nx-menu'), '#373a4b');
  origins.set(row, { emoji, box, fill, at: performance.now() });
}

const resizes = new WeakMap<HTMLElement, Animation[]>();

/** Меняем размер самой подложки, не масштабируя текст. Лента получает
 * промежуточную высоту, поэтому соседние сообщения тоже смещаются плавно. */
export function resizeReactionBubble(row: HTMLElement, from: DOMRect): void {
  const bubble = row.querySelector<HTMLElement>('.cxm-bubble');
  if (!bubble?.animate || !from.height || !motion.canMove()) return;
  resizes.get(bubble)?.forEach((a) => a.cancel());
  resizes.delete(bubble);
  const to = bubble.getBoundingClientRect();
  const delta = from.height - to.height;
  if (!to.height || (Math.abs(delta) < 1 && Math.abs(from.width - to.width) < 1)) return;
  const shrinking = delta > 0;
  const timing = { duration: shrinking ? 245 : 210, easing: 'cubic-bezier(.28,.04,.18,1)' };
  const dimensions = (b: DOMRect) => ({ width: b.width + 'px', height: b.height + 'px' });
  const text = bubble.querySelector<HTMLElement>(':scope > .cxm-text');
  const animations: Animation[] = [];
  if (text) {
    // Распорка под время не должна переносить текст в середине перехода.
    const width = text.getBoundingClientRect().width + 'px';
    animations.push(text.animate([{ width }, { width }], timing));
  }
  const meta = bubble.querySelector<HTMLElement>(':scope > .cxm-foot > .cxm-meta');
  if (meta && delta) animations.push(meta.animate([{ translate: `0 ${delta}px` }, { translate: '0 0' }], timing));
  const resize = bubble.animate([dimensions(from), dimensions(to)], timing);
  animations.push(resize);
  resizes.set(bubble, animations);
  resize.onfinish = () => { if (resizes.get(bubble) === animations) resizes.delete(bubble); };
}

/** Вызывается до отрисовки кадра, когда React уже расставил капсулы в строке. */
export function animateReactions(row: HTMLElement, before: MessageReactions = {}, after: MessageReactions = {}): void {
  const origin = origins.get(row);
  origins.delete(row);
  if (!motion.canMove()) return;
  const changed = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const emoji of changed) {
    if ((before[emoji]?.length ?? 0) === (after[emoji]?.length ?? 0)) changed.delete(emoji);
  }
  if (!changed.size) return;
  for (const chip of row.querySelectorAll<HTMLElement>('.cxm-reaction[data-reaction]')) {
    const emoji = chip.dataset.reaction!;
    if (!changed.delete(emoji)) continue;
    if (origin?.emoji === emoji && performance.now() - origin.at < 500 && !before[emoji]?.length) {
      motion.fly(origin.box, chip, { startFill: origin.fill, fill: computedBg(chip, '#334c75') });
    } else {
      motion.pulse(chip, after[emoji].length > (before[emoji]?.length ?? 0));
    }
  }
  const more = row.querySelector<HTMLElement>('.cxm-reaction-more');
  if (more && changed.size) motion.pulse(more, Object.keys(after).length >= Object.keys(before).length);
}

/** Снятая капсула стягивается к своему эмодзи, с учётом аватарок слева. */
export function spawnReactionGhost(el: HTMLElement): void {
  if (!motion.canMove() || el.hasAttribute('data-flying')) return;
  const rect = el.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return;
  const icon = el.querySelector('.cxm-reaction-emoji')?.getBoundingClientRect() ?? rect;
  const ghost = el.cloneNode(true) as HTMLElement;
  ghost.removeAttribute('data-reaction');
  ghost.classList.add('cxm-reaction-leaving');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.inert = true;
  Object.assign(ghost.style, {
    position: 'fixed', left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`,
    margin: '0', zIndex: '2147483500', pointerEvents: 'none', background: getComputedStyle(el).backgroundColor,
    transformOrigin: `${icon.left + icon.width / 2 - rect.left}px ${icon.top + icon.height / 2 - rect.top}px`,
  });
  (el.closest('.nx') || document.body).append(ghost);
  window.setTimeout(() => ghost.remove(), 200);
}
