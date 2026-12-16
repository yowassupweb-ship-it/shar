/**
 * Скользящая подложка активного пункта для всех переключателей `.nx-segment`.
 *
 * Раньше активная вкладка просто меняла фон: переключение читалось как вспышка.
 * Теперь у каждого сегмента одна подложка (псевдоэлемент), которая перетекает
 * к выбранному пункту с той же кривой, что и индикатор нижнего меню. Работает
 * автоматически для любого сегмента в документе, включая листы и меню в порталах.
 */

const ACTIVE = ':scope > button[aria-pressed="true"], :scope > button[aria-selected="true"], :scope > button[aria-checked="true"]';

function activeButton(seg: HTMLElement): HTMLElement | null {
  return seg.querySelector<HTMLElement>(ACTIVE);
}

function place(seg: HTMLElement) {
  const btn = activeButton(seg);
  if (!btn) {
    seg.style.setProperty('--seg-o', '0');
    return;
  }
  const sr = seg.getBoundingClientRect();
  const br = btn.getBoundingClientRect();
  if (sr.width < 1 || br.width < 1 || br.height < 1) {
    seg.style.setProperty('--seg-o', '0');
    return;
  }
  const radius = getComputedStyle(btn).borderRadius;
  // Координаты считаем в системе самой ленты (с учётом прокрутки), а не окна:
  // подложка лежит внутри сегмента и должна ехать вместе с его содержимым.
  const x = br.left - sr.left - seg.clientLeft + seg.scrollLeft;
  const y = br.top - sr.top - seg.clientTop + seg.scrollTop;
  seg.style.setProperty('--seg-x', `${x}px`);
  seg.style.setProperty('--seg-y', `${y}px`);
  seg.style.setProperty('--seg-w', `${br.width}px`);
  seg.style.setProperty('--seg-h', `${br.height}px`);
  seg.style.setProperty('--seg-r', radius);
  seg.style.setProperty('--seg-o', '1');
  if (seg.dataset.segReady !== 'true') {
    // Сначала фиксируем стартовое положение без перехода, потом включаем анимацию:
    // при первом появлении подложка стоит на месте, а не выезжает из нуля.
    seg.getBoundingClientRect();
    seg.dataset.segReady = 'true';
  }
}

export function installSlidingSegments(): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {};
  const seen = new WeakSet<HTMLElement>();
  const seenBtns = new WeakSet<HTMLElement>();
  const ro = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver((entries) => {
      const segs = new Set<HTMLElement>();
      for (const entry of entries) {
        const target = entry.target as Element;
        const seg = target.matches('.nx-segment') ? target as HTMLElement : target.closest<HTMLElement>('.nx-segment');
        if (seg) segs.add(seg);
      }
      segs.forEach(place);
    })
    : null;

  const enhance = (seg: HTMLElement) => {
    if (!seen.has(seg)) {
      seen.add(seg);
      ro?.observe(seg);
    }
    for (const btn of Array.from(seg.querySelectorAll<HTMLElement>(':scope > button'))) {
      if (seenBtns.has(btn)) continue;
      seenBtns.add(btn);
      ro?.observe(btn);
    }
    place(seg);
  };

  const scan = (root: ParentNode) => {
    if (root instanceof HTMLElement && root.matches('.nx-segment')) enhance(root);
    root.querySelectorAll?.<HTMLElement>('.nx-segment').forEach(enhance);
  };

  scan(document);

  const mo = new MutationObserver((records) => {
    const touched = new Set<HTMLElement>();
    for (const r of records) {
      if (r.type === 'attributes') {
        const target = r.target as Element;
        const seg = target.closest<HTMLElement>('.nx-segment');
        if (seg) touched.add(seg);
      } else if (r.type === 'childList') {
        const seg = (r.target as Element).closest?.<HTMLElement>('.nx-segment');
        if (seg) {
          enhance(seg);
          touched.add(seg);
        }
        r.addedNodes.forEach((n) => { if (n.nodeType === 1) scan(n as Element); });
      }
    }
    touched.forEach(place);
  });
  mo.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['aria-pressed', 'aria-selected', 'aria-checked'],
  });

  return () => {
    mo.disconnect();
    ro?.disconnect();
  };
}
