import { useEffect, useRef, type ReactNode } from 'react';
import type { SectionId } from './sections';

/**
 * Значки нижнего меню — набор художника («Навигация SHAR»): контурная линия на currentColor и подвижная
 * деталь, которая откликается на нажатие.
 *
 * Почему не картинки, как раньше (public/icons/nav-v2): объёмные PNG приходилось отделять тенью на светлой
 * теме, и при нажатии они молчали. Контур красится токенами — неактивный раздел `--text-2`, открытый
 * `--accent-color` (shell.css), — так что одна иконка годится обеим темам и Shar OS.
 *
 * Геометрия и движения сняты из макета 1:1: толщина линии у каждого значка своя (1,6 или 1,65),
 * смещение детали — в пикселях viewBox.
 */

interface Gesture {
  /** Смещение подвижной детали в крайней точке, px. */
  x?: number;
  y?: number;
  /** Взмах вместо сдвига: масштаб по вертикали (клапан конверта у почты). */
  flap?: number;
  /** Длительность, мс. */
  duration: number;
  /** Где движение в крайней точке — доля длительности. */
  peak: number;
}

interface IconDef {
  /** Неподвижный силуэт раздела. */
  body: ReactNode;
  /** Подвижная деталь; без движения значок просто стоит на месте (дела у «Ещё»). */
  detail?: ReactNode;
  /** Толщина линии — у художника своя для каждого значка. */
  width: number;
  /** Точка, вокруг которой масштабируется деталь (для сдвига не важна). */
  origin?: string;
  gesture?: Gesture;
}

const ICONS: Record<SectionId, IconDef> = {
  chats: {
    width: 1.6,
    body: <path d="M3.2 12.35v1.25a3.75 3.75 0 0 0 2.9 3.65v2.85l3.64-2.75h2.91a3.75 3.75 0 0 0 2.63-1.08" />,
    detail: (
      <>
        <path d="M10.12 3.85h6.83a3.95 3.95 0 0 1 3.95 3.95v2.5c0 1.53-.9 2.93-2.25 3.57v2.28l-3.25-1.9h-5.28a3.95 3.95 0 0 1-3.95-3.95V7.8a3.95 3.95 0 0 1 3.95-3.95Z" />
        <g fill="currentColor" stroke="none">
          <circle cx="10.25" cy="9.03" r=".8" /><circle cx="13.535" cy="9.03" r=".8" /><circle cx="16.82" cy="9.03" r=".8" />
        </g>
      </>
    ),
    gesture: { x: 0.7, y: -1.05, duration: 330, peak: 0.39 },
  },
  tasks: {
    width: 1.6,
    body: <path d="M20.75 8.35v8.5a3.1 3.1 0 0 1-3.1 3.1h-9.4" />,
    detail: (
      <>
        <rect x="3.3" y="4.05" width="14.15" height="12.65" rx="2.85" />
        <path d="m7.25 10.5 2.06 2.06 4.34-4.35" />
      </>
    ),
    gesture: { x: 0.85, y: 0.85, duration: 315, peak: 0.34 },
  },
  calendar: {
    width: 1.6,
    body: <path d="M3.85 11.15h16.3m0 1.95v3.4a3.45 3.45 0 0 1-3.45 3.45H7.3a3.45 3.45 0 0 1-3.45-3.45v-3.4" />,
    detail: <path d="M3.85 11.15V8.8A3.45 3.45 0 0 1 7.3 5.35h9.4a3.45 3.45 0 0 1 3.45 3.45v2.35M8.1 3.8v3.3m7.8-3.3v3.3" />,
    gesture: { y: -0.7, duration: 330, peak: 0.39 },
  },
  contacts: {
    width: 1.65,
    body: (
      <>
        <circle cx="9.15" cy="8.05" r="3.18" />
        <path d="M9.15 19.15H4.7c-1.47 0-2.07-.88-1.55-2.17.82-2.05 3.01-3.32 6-3.32s5.18 1.27 6 3.32c.52 1.29-.08 2.17-1.55 2.17Z" />
      </>
    ),
    detail: <path d="M15.25 5.6a2.95 2.95 0 1 1 0 5.9m2.39 2.48c1.59.45 2.73 1.47 3.29 2.9.55 1.4-.09 2.27-1.54 2.27h-.95" />,
    gesture: { y: -0.85, duration: 325, peak: 0.4 },
  },
  // У файлов художник оставил одну деталь — облако и есть весь значок.
  files: {
    width: 1.6,
    body: null,
    detail: <path d="M7.05 18.2c-2.42 0-4.3-1.82-4.3-4.2 0-2.17 1.52-3.85 3.58-4.17a5.78 5.78 0 0 1 11.08.87h.48a3.75 3.75 0 0 1 0 7.5Z" />,
    gesture: { y: -1.15, duration: 350, peak: 0.38 },
  },
  mail: {
    width: 1.65,
    body: <path d="M12 5.12c-7.86 0-9.05.67-9.05 6.88S4.14 18.88 12 18.88s9.05-.67 9.05-6.88S19.86 5.12 12 5.12Z" />,
    detail: <path d="M4.08 7.46c3.41 3.14 5.92 5.17 7.92 5.17s4.51-2.03 7.92-5.17" />,
    // Клапан взмахивает вокруг верхней кромки конверта, а не вокруг центра значка.
    origin: '12px 7.46px',
    gesture: { flap: 0.66, duration: 355, peak: 0.4 },
  },
  office: {
    width: 1.65,
    body: <path d="M7.65 5.35 14.7 3.4c1.94-.52 3.2.22 3.71 2.09l2.18 8.05c.43 1.63.04 2.74-1.22 3.41" />,
    detail: (
      <>
        <rect x="3.76" y="7.28" width="12.82" height="13.12" rx="3.05" />
        <path d="M7.4 11.63h5.47m-5.47 3.5h3.73" />
      </>
    ),
    gesture: { x: -0.6, y: 0.75, duration: 345, peak: 0.38 },
  },
  // «Ещё» художник не рисовал (в наборе семь разделов) — те же четыре плитки, что были на картинке, но линией.
  more: {
    width: 1.6,
    body: (
      <>
        <rect x="3.7" y="3.7" width="7" height="7" rx="2" /><rect x="13.3" y="3.7" width="7" height="7" rx="2" />
        <rect x="3.7" y="13.3" width="7" height="7" rx="2" /><rect x="13.3" y="13.3" width="7" height="7" rx="2" />
      </>
    ),
  },
};

const EASE = 'cubic-bezier(.36, 0, .32, 1)';

/** Крайняя точка движения: сдвиг или взмах. */
function far(g: Gesture) {
  return g.flap ? `scaleY(${g.flap})` : `translate(${g.x ?? 0}px, ${g.y ?? 0}px)`;
}

export function NavIcon({ id }: { id: SectionId }) {
  const def = ICONS[id];
  const detailRef = useRef<SVGGElement>(null);
  // Движение «в полёте»: пока не доиграло, повторное нажатие его не перезапускает — иначе значок дёргается.
  const running = useRef<Animation | null>(null);

  useEffect(() => {
    const detail = detailRef.current;
    // Нажатие слушаем на пункте меню, а не на ссылке: так оживает и Enter/пробел с клавиатуры.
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
    // Почему не click: shared/navigation/internalLinks перехватывает нажатия по ссылкам Шара в перехвате на
    // document и гасит событие (preventDefault + stopPropagation), до пункта меню click не доходит. pointerdown
    // приходит раньше и никем не глушится — значок откликается в момент касания, как в макете.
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
      <svg
        className="nx-nav-glyph"
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={def.width}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {def.body && <g data-part="body">{def.body}</g>}
        {def.detail && (
          <g ref={detailRef} data-part="detail" style={{ transformBox: 'view-box', transformOrigin: def.origin ?? '12px 12px' }}>
            {def.detail}
          </g>
        )}
      </svg>
    </span>
  );
}
