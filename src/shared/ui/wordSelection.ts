/**
 * Двойной тап по слову в тексте Шара.
 *
 * iOS и Safari выбирают слово вместе с пробелом после него: при копировании
 * в буфер уезжает лишний пробел, а подсветка тянется на пустое место. После
 * двойного тапа (и двойного щелчка мышью) подрезаем выделение на эти пробелы.
 *
 * Трогаем только одиночное слово: фразу, абзац и выделение мышью с пробелами
 * внутри не переписываем.
 */
function trimWordSelection() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount !== 1 || sel.isCollapsed) return;
  const text = sel.toString();
  if (!text) return;
  const trimmed = text.replace(/[\s\u00A0]+$/, '');
  if (trimmed === text || !trimmed) return;
  if (/\s/.test(trimmed)) return;

  const before = sel.getRangeAt(0).cloneRange();
  const editable = sel as Selection & { modify?: (alter: string, direction: string, granularity: string) => void };
  if (typeof editable.modify !== 'function') return;
  const extra = text.length - trimmed.length;
  for (let i = 0; i < extra; i += 1) editable.modify('extend', 'backward', 'character');
  // Не вышло (другая платформа, неожиданное направление) — оставляем как было.
  if (sel.toString().replace(/[\s\u00A0]+$/, '') !== trimmed) {
    sel.removeAllRanges();
    sel.addRange(before);
  }
}

let installed = false;

export function installWordSelectionTrim() {
  if (installed || typeof document === 'undefined') return;
  installed = true;

  const soon = () => {
    window.setTimeout(trimWordSelection, 0);
    // iOS иногда применяет своё выделение чуть позже touchend.
    window.setTimeout(trimWordSelection, 90);
    window.setTimeout(trimWordSelection, 220);
  };

  document.addEventListener('dblclick', soon, true);

  let lastTap = 0;
  let x = 0;
  let y = 0;
  document.addEventListener('touchend', (e) => {
    if (e.touches.length) return;
    const t = e.changedTouches[0];
    if (!t) return;
    const now = Date.now();
    const double = now - lastTap < 350 && Math.hypot(t.clientX - x, t.clientY - y) < 30;
    lastTap = double ? 0 : now;
    x = t.clientX;
    y = t.clientY;
    if (double) soon();
  }, true);
}
