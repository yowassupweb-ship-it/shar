import { useEffect, useRef, type SVGProps } from 'react';

/**
 * Значки поля сообщения — набор художника SHAR (SHAR-composer): контурная линия 1,65 на currentColor.
 *
 * У художника три состояния (normal/active/disabled) с зашитыми цветами; здесь один рисунок — цвет
 * берут кнопки (у отправки — белый на акценте, у скрепки и микрофона — как у соседних кнопок),
 * недоступное состояние даёт `:disabled` в стилях.
 */

type P = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 20, children, ...rest }: P) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  );
}

/** Микрофон — запись голосового. */
export const ComposerMic = (p: P) => (
  <Svg {...p}>
    <rect x="8.5" y="2.65" width="7" height="12" rx="3.5" />
    <path d="M5.15 10.52v.64a6.85 6.85 0 0 0 13.7 0v-.64M12 18.01v3.34" />
  </Svg>
);

/** Скрепка — прикрепить фото или файл. При нажатии «расстёгивается»: верхняя дуга отгибается и возвращается
 *  (анимация художника, SMIL — форма пути меняется, обычным transform такого изгиба не сделать). */
const CLIP_REST = 'M17.35 8.65C17.35 11.08 17.35 13.52 17.35 15.95C17.35 19.03 15.88 20.5 12.8 20.5h-1.6c-3.08 0-4.55-1.47-4.55-4.55V5.35q0-1.85 1.85-1.85h3.65Q14 3.5 14 5.35v9.8a2 2 0 0 1-4 0v-7.4';
const CLIP_BEND = 'M20.35 9.08C18.55 11.42 17.35 13.22 17.35 15.95C17.35 19.03 15.88 20.5 12.8 20.5h-1.6c-3.08 0-4.55-1.47-4.55-4.55V5.35q0-1.85 1.85-1.85h3.65Q14 3.5 14 5.35v9.8a2 2 0 0 1-4 0v-7.4';

export const ComposerAttach = ({ size = 20, ...p }: P) => {
  const svg = useRef<SVGSVGElement>(null);
  const shape = useRef<SVGAnimateElement>(null);

  useEffect(() => {
    // pointerdown, а не click: меню вложений открывается по клику, а отклик нужен в момент касания
    // (и клик по ссылкам Шара в приложении перехватывается раньше — pointerdown доходит всегда).
    const host = svg.current?.closest('button');
    if (!host) return undefined;
    const play = () => {
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      shape.current?.beginElement();
    };
    host.addEventListener('pointerdown', play);
    return () => host.removeEventListener('pointerdown', play);
  }, []);

  return (
    <svg
      ref={svg}
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...p}
    >
      <g transform="rotate(38 12 12)">
        <path d={CLIP_REST}>
          <animate
            ref={shape}
            attributeName="d"
            begin="indefinite"
            dur="380ms"
            restart="whenNotActive"
            calcMode="spline"
            keyTimes="0;0.36842105;1"
            keySplines=".36 0 .32 1;.36 0 .32 1"
            values={`${CLIP_REST};${CLIP_BEND};${CLIP_REST}`}
            fill="remove"
          />
        </path>
      </g>
    </svg>
  );
};

/** Отправить — стрелка вверх, но линией художника (2,05 — чуть плотнее остальных, чтобы читалась в синей кнопке). */
export const ComposerSend = (p: P) => (
  <Svg {...p} strokeWidth={2.05}>
    <path d="M12 19.8V4.2m-6.35 6.35L12 4.2l6.35 6.35" />
  </Svg>
);
