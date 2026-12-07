import { useEffect, useRef } from 'react';
import { SECTION_GLYPHS, SectionGlyph, type Gesture } from '@/shared/ui/SectionGlyphs';
import type { SectionId } from './sections';

/**
 * Значок раздела в нижнем меню: сам рисунок — в shared/ui/SectionGlyphs (он же нужен пустым состояниям),
 * здесь только отклик на нажатие — художник двигает подвижную деталь значка.
 *
 * Почему не `click`: shared/navigation/internalLinks перехватывает нажатия по ссылкам Шара в перехвате на
 * document и гасит событие, до пункта меню click не доходит. pointerdown приходит раньше и никем не глушится —
 * значок откликается в момент касания, как в макете.
 */

const EASE = 'cubic-bezier(.36, 0, .32, 1)';

/** Крайняя точка движения: сдвиг или взмах. */
function far(g: Gesture) {
  return g.flap ? `scaleY(${g.flap})` : `translate(${g.x ?? 0}px, ${g.y ?? 0}px)`;
}

export function NavIcon({ id }: { id: SectionId }) {
  const def = SECTION_GLYPHS[id];
  const detailRef = useRef<SVGGElement>(null);
  // Движение «в полёте»: пока не доиграло, повторное нажатие его не перезапускает — иначе значок дёргается.
  const running = useRef<Animation | null>(null);

  useEffect(() => {
    const detail = detailRef.current;
    // Нажатие слушаем на пункте меню: так оживает и Enter/пробел с клавиатуры.
    const item = detail?.closest<HTMLElement>('.nx-nav-item');
    const gesture = def.gesture;
    if (!detail || !item || !gesture || typeof detail.animate !== 'function') return undefined;

    const play = () => {
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      const active = running.current;
      if (active && (active.pending || active.playState === 'running')) return;
      const rest = gesture.flap ? 'scaleY(1)' : 'translate(0px, 0px)';
      running.current = detail.animate(
        [
          { transform: rest, offset: 0, easing: EASE },
          { transform: far(gesture), offset: gesture.peak, easing: EASE },
          { transform: rest, offset: 1 },
        ],
        { duration: gesture.duration },
      );
    };
    const onDown = (event: PointerEvent) => { if (event.button === 0) play(); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') play(); };

    item.addEventListener('pointerdown', onDown);
    item.addEventListener('keydown', onKey);
    return () => {
      item.removeEventListener('pointerdown', onDown);
      item.removeEventListener('keydown', onKey);
    };
  }, [def]);

  return (
    <span className="nx-nav-icon" aria-hidden="true">
      <SectionGlyph id={id} ref={detailRef} />
    </span>
  );
}
