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
  if (chip || !source) return;
  const box = (source.querySelector('img') ?? source).getBoundingClientRect();
  if (box.width < 2 || box.height < 2) return;
  const fill = computedBg(source.closest('.nx-menu'), '#373a4b');
  origins.set(row, { emoji, box, fill, at: performance.now() });
}

const resizes = new WeakMap<HTMLElement, Animation[]>();
const shrinkTiming = { duration: 265, easing: 'cubic-bezier(.42,0,.24,1)' };

export type ReactionLayout = {
  bubble?: DOMRect;
  line: HTMLElement;
  outerHeight?: number;
  positions: Map<string, DOMRect>;
  leaving: HTMLElement[];
};

/** До обновления DOM запоминаем только меняющуюся строку. Снятие кликом, из меню
 * и с другого устройства проходит одинаково, без задержки изменения самих данных. */
export function measureReactions(line: HTMLElement, before: MessageReactions = {}, after: MessageReactions = {}): ReactionLayout | null {
  const keys = Object.keys(before);
  const changed = keys.some((emoji) => (before[emoji]?.length ?? 0) !== (after[emoji]?.length ?? 0));
  if (!changed && keys.length === Object.keys(after).length) return null;
  const layout: ReactionLayout = {
    line,
    bubble: line.querySelector('.cxm-bubble')?.getBoundingClientRect(),
    positions: new Map(),
    leaving: [],
  };
  if (!keys.length || !line.parentElement) return layout;
  if (line.querySelector(':scope > .cxm-reactions')) layout.outerHeight = line.getBoundingClientRect().height;
  const row = line.parentElement.getBoundingClientRect();
  const visible = Object.keys(after).filter((emoji) => after[emoji]?.length);
  const kept = new Set(visible.slice(0, 3));
  if (visible.length > 3) kept.add('');
  for (const chip of line.querySelectorAll<HTMLElement>('.cxm-reaction')) {
    const emoji = chip.dataset.reaction ?? ''; // пустой ключ — счётчик остальных
    const box = chip.getBoundingClientRect();
    if (kept.has(emoji)) {
      layout.positions.set(emoji, box);
    } else if (box.width && box.height && !chip.hasAttribute('data-flying')) {
      const ghost = chip.cloneNode(true) as HTMLElement;
      ghost.removeAttribute('data-reaction');
      ghost.dataset.leaving = emoji;
      ghost.classList.add('cxm-reaction-leaving');
      ghost.setAttribute('aria-hidden', 'true');
      ghost.inert = true;
      Object.assign(ghost.style, {
        left: `${box.left - row.left}px`, top: `${box.top - row.top}px`,
        width: `${box.width}px`, height: `${box.height}px`, background: getComputedStyle(chip).backgroundColor,
      });
      layout.leaving.push(ghost);
    }
  }
  return layout;
}

/** Не даём соседним реакциям занять место исчезающей в первый же кадр. */
function settleReactions(row: HTMLElement, layout: ReactionLayout) {
  // У фото реакции лежат отдельной строкой под снимком. Сам снимок остаётся неподвижен.
  const line = layout.line;
  line.getAnimations().find((a) => a.id === 'cxm-height')?.cancel();
  if (layout.outerHeight) {
    const gap = layout.outerHeight - line.getBoundingClientRect().height;
    if (gap > 1) line.animate([{ paddingBottom: `${gap}px` }, { paddingBottom: '0px' }], { ...shrinkTiming, id: 'cxm-height' });
  }
  for (const ghost of layout.leaving) {
    row.append(ghost);
    const fade = ghost.animate([{ opacity: 1, scale: 1 }, { opacity: 0, scale: .88 }],
      { duration: 205, easing: 'cubic-bezier(.36, 0, .35, 1)' });
    fade.onfinish = fade.oncancel = () => ghost.remove();
  }
  if (!layout.positions.size) return;
  for (const chip of line.querySelectorAll<HTMLElement>('.cxm-reaction')) {
    const from = layout.positions.get(chip.dataset.reaction ?? '');
    if (!from) continue;
    chip.getAnimations().find((a) => a.id === 'cxm-reflow')?.cancel();
    const to = chip.getBoundingClientRect();
    const x = from.left - to.left;
    const y = from.top - to.top;
    if (Math.abs(x) < 1 && Math.abs(y) < 1) continue;
    chip.animate([{ translate: `${x}px ${y}px` }, { translate: '0 0' }], {
      id: 'cxm-reflow', duration: 190, delay: layout.leaving.length ? 75 : 0,
      fill: 'backwards', easing: 'cubic-bezier(.39, .06, .26, 1)',
    });
  }
}

/** Меняем размер самой подложки, не масштабируя текст. Лента получает
 * промежуточную высоту, поэтому соседние сообщения тоже смещаются плавно. */
function resizeReactionBubble(row: HTMLElement, from: DOMRect): void {
  const bubble = row.querySelector<HTMLElement>('.cxm-bubble');
  if (!bubble?.animate || !from.height || !motion.canMove()) return;
  resizes.get(bubble)?.forEach((a) => a.cancel());
  resizes.delete(bubble);
  const to = bubble.getBoundingClientRect();
  const delta = from.height - to.height;
  if (!to.height || (Math.abs(delta) < 1 && Math.abs(from.width - to.width) < 1)) return;
  const shrinking = delta > 0;
  const timing = shrinking ? shrinkTiming : { duration: 210, easing: 'cubic-bezier(.28,.04,.18,1)' };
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
export function animateReactions(row: HTMLElement, before: MessageReactions = {}, after: MessageReactions = {}, layout: ReactionLayout | null = null): void {
  const origin = origins.get(row);
  origins.delete(row);
  if (!motion.canMove()) return;
  const changed = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const emoji of changed) {
    if ((before[emoji]?.length ?? 0) === (after[emoji]?.length ?? 0)) changed.delete(emoji);
  }
  if (!changed.size) return;
  // Повторный выбор во время затухания сразу возвращает единственную живую кнопку.
  for (const ghost of row.querySelectorAll<HTMLElement>(':scope > .cxm-reaction-leaving')) {
    if (after[ghost.dataset.leaving!]?.length || (!ghost.dataset.leaving && Object.keys(after).length > 3)) ghost.remove();
  }
  if (layout?.bubble) resizeReactionBubble(row, layout.bubble);
  if (layout && typeof row.animate === 'function') settleReactions(row, layout);
  for (const chip of row.querySelectorAll<HTMLElement>('.cxm-reaction[data-reaction]')) {
    const emoji = chip.dataset.reaction!;
    if (!changed.delete(emoji)) continue;
    if (origin?.emoji === emoji && performance.now() - origin.at < 500 && !before[emoji]?.length) {
      motion.fly(origin.box, chip, { startFill: origin.fill, fill: computedBg(chip, '#334c75') });
    } else {
      motion.pulse(chip, after[emoji].length > (before[emoji]?.length ?? 0));
    }
  }
  const more = row.querySelector<HTMLElement>('.cxm-line .cxm-reaction-more');
  if (more && changed.size) motion.pulse(more, Object.keys(after).length >= Object.keys(before).length);
}
