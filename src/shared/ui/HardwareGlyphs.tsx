import type { SVGProps } from 'react';

/**
 * Иконки железа для индикатора загруженности в шапке Shar OS:
 * процессор, оперативная память и видеопамять. Контурные, 24×24, currentColor.
 */

type P = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 14, children, ...rest }: P) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  );
}

/** CPU — кристалл с контактами. */
export const CpuGlyph = (p: P) => (
  <Svg {...p}>
    <rect x="6" y="6" width="12" height="12" rx="2" />
    <rect x="9.5" y="9.5" width="5" height="5" rx=".8" />
    <path d="M9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3" />
  </Svg>
);

/** RAM — планка памяти. */
export const RamGlyph = (p: P) => (
  <Svg {...p}>
    <rect x="2.5" y="6.5" width="19" height="11" rx="1.7" />
    <path d="M6.5 10v3.5M10.2 10v3.5m3.6-3.5v3.5m3.7-3.5v3.5M5.5 17.5v2m4-2v2m5-2v2m4-2v2" />
  </Svg>
);

/** VRAM — видеокарта с вентиляторами. */
export const VramGlyph = (p: P) => (
  <Svg {...p}>
    <rect x="4" y="6" width="17" height="11.5" rx="1.5" />
    <path d="M2 4.5v15M4 17.5h2.5m3 0V20h6v-2.5" />
    <circle cx="9.5" cy="11.75" r="2.5" />
    <circle cx="16" cy="11.75" r="2.5" />
  </Svg>
);
