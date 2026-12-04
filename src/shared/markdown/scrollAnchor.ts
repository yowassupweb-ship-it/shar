/**
 * Смена режима «Просмотр ↔ Правка» не должна уводить человека в другое место текста: запоминаем первый видимый блок
 * листа markdown и его сдвиг от верха области прокрутки, а после перерисовки ставим тот же блок на то же место.
 * Общее для задач и заметок: лист у них один и тот же (VisualEditor + .nve-sheet).
 */

/** Точка в тексте, к которой возвращаемся при смене режима: номер видимого блока и его сдвиг. */
export type ScrollAnchor = { index: number; delta: number };

/** Первый видимый блок содержимого и его сдвиг от верха области прокрутки. */
export function captureScrollAnchor(root: HTMLElement | null): ScrollAnchor | null {
  if (!root) return null;
  const content = root.querySelector('.nve-content');
  const box = root.getBoundingClientRect();
  const children = content ? [...content.children] : [];
  for (let index = 0; index < children.length; index += 1) {
    const rect = children[index].getBoundingClientRect();
    if (rect.bottom <= box.top + 1) continue;
    return { index, delta: rect.top - box.top };
  }
  return null;
}

/** Ставим тот же блок на то же место экрана — редактор и просмотр дают одинаковый DOM. */
export function applyScrollAnchor(root: HTMLElement, saved: ScrollAnchor): boolean {
  const content = root.querySelector('.nve-content');
  const child = content?.children[saved.index];
  if (!child) return false;
  const box = root.getBoundingClientRect();
  root.scrollTop += (child.getBoundingClientRect().top - box.top) - saved.delta;
  return true;
}
