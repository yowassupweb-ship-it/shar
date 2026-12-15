import type { SVGProps } from 'react';

/**
 * Значки инструментов «Заявки» и «Управление заявками» — рисунки художника SHAR (requests / request-management),
 * линия 1,65 на currentColor. Живут в shared, потому что нужны и в «Ещё», и внутри самих заявок:
 * фича не может брать значок у другой фичи напрямую.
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

/** Заявки — конверт в лотке. */
export const ToolLeads = (p: P) => (
  <Svg {...p}>
    <path d="M5.15 10.06V6.42A2.56 2.56 0 0 1 7.71 3.86h8.58a2.56 2.56 0 0 1 2.56 2.56v3.64M5.85 4.87l4.75 3.59a2.3 2.3 0 0 0 2.8 0l4.75-3.59M3.05 12.7h4.11c.76 0 1.03.19 1.41.88.62 1.12 1.7 1.6 3.43 1.6s2.81-.48 3.43-1.6c.38-.69.65-.88 1.41-.88h4.11v4.55c0 1.97-1.02 2.98-2.98 2.98H6.03c-1.96 0-2.98-1.01-2.98-2.98Z" />
  </Svg>
);

/** Управление заявками — планшет с галочками. */
export const ToolLeadManagement = (p: P) => (
  <Svg {...p}>
    <path d="M8.45 5.08H7.21a2.92 2.92 0 0 0-2.92 2.93v9.92a2.92 2.92 0 0 0 2.92 2.92h9.58a2.92 2.92 0 0 0 2.92-2.92V8.01a2.92 2.92 0 0 0-2.92-2.93h-1.24" />
    <rect x="8.55" y="2.95" width="6.9" height="4.02" rx="1.75" />
    <path d="m7.64 11.42 1.09 1.09 2.14-2.27m2.55 1.13h2.88m-8.66 4.91 1.09 1.09 2.14-2.27m2.55 1.13h2.88" />
  </Svg>
);

/** Техподдержка — гарнитура с микрофоном. */
export const ToolSupport = (p: P) => (
  <Svg {...p}>
    <path d="M4.5 13.2v-1.7a7.5 7.5 0 0 1 15 0v1.7" />
    <rect x="3" y="12.3" width="3.8" height="6.2" rx="1.8" />
    <rect x="17.2" y="12.3" width="3.8" height="6.2" rx="1.8" />
    <path d="M19.1 18.5v.5a2.6 2.6 0 0 1-2.6 2.6h-2.1" />
  </Svg>
);
