import { useSyncExternalStore } from 'react';

/**
 * Единая политика пространства. Раньше каждый раздел держал свой порог (640, 760, 861, 899…),
 * и на 820 px задачи были двухпанельными, а почта — однопанельной: поведение окна было
 * непредсказуемым. Теперь шкала одна на весь продукт:
 *
 *   compact  (< 760)      — одна область за раз;
 *   regular  (760–1199)   — список + содержимое;
 *   expanded (≥ 1200)     — можно третью панель (inspector, «Ядро», комментарии).
 *
 * Если разделу нужно больше места (например, документу в «Офисе»), он не двигает общий порог,
 * а сам решает, что убрать в regular (свернуть список, открыть панель поверх).
 * CSS использует те же числа: 759.98px — тот же порог compact (в media queries нельзя
 * подставить переменную, поэтому значение продублировано и проверяется тестом layout-policy.test.mjs).
 */
export const COMPACT_MAX = 759.98;
export const EXPANDED_MIN = 1200;

export type LayoutMode = 'compact' | 'regular' | 'expanded';

export const LAYOUT_QUERY = {
  compact: `(max-width: ${COMPACT_MAX}px)`,
  /** От 760 px и шире: та же граница, что и у compact, без зазора в один пиксель. */
  wide: `(min-width: ${COMPACT_MAX + 0.02}px)`,
  expanded: `(min-width: ${EXPANDED_MIN}px)`,
} as const;

const mqSubscriptions = new Map<string, (notify: () => void) => () => void>();
function subscribeTo(query: string) {
  let fn = mqSubscriptions.get(query);
  if (!fn) {
    fn = (notify: () => void) => {
      const mq = window.matchMedia(query);
      mq.addEventListener('change', notify);
      return () => mq.removeEventListener('change', notify);
    };
    mqSubscriptions.set(query, fn);
  }
  return fn;
}

const mqSnapshots = new Map<string, () => boolean>();
function snapshotOf(query: string) {
  let fn = mqSnapshots.get(query);
  if (!fn) {
    fn = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
    mqSnapshots.set(query, fn);
  }
  return fn;
}

/** Подписка на media query с общим кэшем: несколько разделов не плодят свои matchMedia. */
export function useMediaQuery(query: string) {
  return useSyncExternalStore(subscribeTo(query), snapshotOf(query), () => false);
}

export const useCompactLayout = () => useMediaQuery(LAYOUT_QUERY.compact);
export const useWideLayout = () => useMediaQuery(LAYOUT_QUERY.wide);
export function useLayoutMode(): LayoutMode {
  const compact = useMediaQuery(LAYOUT_QUERY.compact);
  const expanded = useMediaQuery(LAYOUT_QUERY.expanded);
  return compact ? 'compact' : expanded ? 'expanded' : 'regular';
}

/** Для обработчиков вне React (URL, жесты): тот же порог, без своего matchMedia-литерала. */
export const isCompactLayout = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(LAYOUT_QUERY.compact).matches;

/** Режим по конкретной ширине — для тестов и для расчётов «хватит ли места». */
export function layoutModeOf(width: number): LayoutMode {
  if (width <= COMPACT_MAX) return 'compact';
  if (width >= EXPANDED_MIN) return 'expanded';
  return 'regular';
}
