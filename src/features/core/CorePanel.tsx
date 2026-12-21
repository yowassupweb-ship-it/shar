import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import Splitter from '@/shared/ui/Splitter';
import { SectionLoading } from '@/shared/ui/SectionLoading';
import { closeCorePanel, PANEL_DEFAULT, PANEL_MIN, setCorePanelWidth, toggleCorePanel, useCorePanel } from './panel';

const CoreScreen = lazy(() => import('./CoreScreen'));

export const CORE_PANEL_ID = 'nx-core-panel';

/**
 * «Ядро» занимает соседнюю колонку каркаса. На телефоне панель закрывает экран целиком.
 *
 * Экран «Ядра» грузится при первом открытии и дальше живёт свёрнутым — переписка не теряется.
 */
export default function CorePanel() {
  const open = useCorePanel((s) => s.open);
  const width = useCorePanel((s) => s.width);
  const [mounted, setMounted] = useState(open);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { if (open) setMounted(true); }, [open]);
  // При закрытии из панели возвращаем фокус кнопке агента. Переход в другой
  // раздел или работу с уже выбранным полем не прерываем.
  useLayoutEffect(() => {
    if (!open) return;
    const root = panel.current;
    return () => {
      if (!root?.contains(document.activeElement)) return;
      document.querySelector<HTMLElement>(`[aria-controls="${CORE_PANEL_ID}"]`)?.focus({ preventScroll: true });
    };
  }, [open]);

  // Ctrl/⌘+A — по физической клавише, как Ctrl+K у поиска (в русской раскладке там «ф»). В полях ввода
  // и в документах/таблицах Офиса это по-прежнему «выделить всё» — там панель не перехватывает.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.code !== 'KeyA' || e.repeat) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .nws-univer, [role="dialog"], [role="menu"]')) return;
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
      e.stopPropagation();
      toggleCorePanel();
    };
    // Сначала активный раздел обрабатывает свою команду (например, Ctrl+A в «Файлах»).
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <aside
      ref={panel}
      id={CORE_PANEL_ID}
      className="nx-core-panel"
      aria-label="Ядро"
      data-open={open || undefined}
      inert={!open}
    >
      <Splitter containerRef={panel} cssVar="--nx-core-w" className="nx-core-sash" label="Ширина Ядра"
        min={PANEL_MIN} initial={PANEL_DEFAULT} maxRatio={0.6} relativeTo="window" edge="left" savedWidth={width} onCommit={setCorePanelWidth} />
      <div className="nx-core-panel-inner">
        {(open || mounted) && (
          <Suspense fallback={<SectionLoading section="core" />}>
            <CoreScreen embedded onClose={closeCorePanel} />
          </Suspense>
        )}
      </div>
    </aside>
  );
}
