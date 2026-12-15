import SharMotion from './sharMotion';

const bound = new WeakSet<HTMLElement>();

function bind(el: HTMLElement): void {
  if (bound.has(el) || el.hasAttribute('data-no-press') || el.hasAttribute('data-shar-press')) return;
  // Кнопки со своим нажатием (--press: none или своя величина) не трогаем — у них своя пластика.
  if (getComputedStyle(el).getPropertyValue('--press').trim()) return;
  bound.add(el);
  el.setAttribute('data-shar-press', 'true');
  SharMotion.press(el);
}

/**
 * Мягкий нажим (73 мс вниз, 286 мс пружиной обратно) для обычных кнопок раздела и порталов оверлеев.
 * Новые кнопки (меню, листы, сообщения) подхватываются наблюдателем.
 */
export function startPressMotion(root: HTMLElement): () => void {
  const scan = (node: Node) => {
    if (!(node instanceof Element)) return;
    if (node instanceof HTMLElement && node.tagName === 'BUTTON') bind(node);
    node.querySelectorAll?.<HTMLElement>('button').forEach(bind);
  };
  root.querySelectorAll<HTMLElement>('button').forEach(bind);
  const mo = new MutationObserver((records) => {
    for (const rec of records) rec.addedNodes.forEach(scan);
  });
  mo.observe(root, { childList: true, subtree: true });
  return () => mo.disconnect();
}
