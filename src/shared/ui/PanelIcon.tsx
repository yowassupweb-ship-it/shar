import type { SVGProps } from 'react';

/**
 * Значки открытия и закрытия боковой панели (Файлы и Офис) — рисунок художника SHAR (panel-open / panel-close):
 * контурная линия 1,65 на currentColor. Стрелка показывает, куда уедет панель.
 */

type P = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 18, children, ...rest }: P) {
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
      <rect x="2.75" y="3.5" width="18.5" height="17" rx="3" />
      <path d="M8.5 3.5v17" />
      {children}
    </svg>
  );
}

/** Панель показать — стрелка вправо. */
export const PanelOpenIcon = (p: P) => <Svg {...p}><path d="M13.5 9 16.5 12 13.5 15" /></Svg>;

/** Панель свернуть — стрелка влево. */
export const PanelCloseIcon = (p: P) => <Svg {...p}><path d="M16.5 9 13.5 12 16.5 15" /></Svg>;
