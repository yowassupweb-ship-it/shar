import type { SVGProps } from 'react';

/**
 * Значки панели форматирования (заметки, документы, задачи) — набор художника SHAR (SHAR-format):
 * контурная линия 1,65 на currentColor.
 *
 * У художника значки лежат в трёх папках — normal, active, disabled — с зашитыми цветами тёмной темы.
 * Здесь один рисунок: обычный цвет берётся из кнопки, нажатая красится акцентом, недоступная тускнеет
 * (visual.css, `.nve-bar .nx-icon-btn`), поэтому набор работает и в светлой теме, и в Shar OS.
 *
 * Толщины линий внутри значка разные (заголовки жирнее, курсив — самая толстая): так задумал художник,
 * поэтому stroke-width стоит у конкретных путей, а не у всего значка.
 */

type P = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 16, children, ...rest }: P) {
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

/** Обычный текст — «¶». Залитый, как и «Ж»: оба знака — про вид текста, а не про линию. */
export const FmtParagraph = (p: P) => (
  <Svg {...p}>
    <path d="M13.25 20.05a.97.97 0 0 1-1.94 0v-6h-.97a5.23 5.23 0 0 1 0-10.46h8.23a.94.94 0 0 1 0 1.88h-1.16v14.58a.96.96 0 0 1-1.92 0V5.47h-2.24Z" stroke="none" fill="currentColor" fillRule="evenodd" />
  </Svg>
);

export const FmtHeading1 = (p: P) => (
  <Svg {...p}>
    <path d="M3.25 5.45v12.7M12.2 5.45v12.7M3.25 11.6h8.95" strokeWidth={1.95} />
    <path d="M16.1 11.88 18.95 10v8.15m-2.38 0h4.72" strokeWidth={1.6} />
  </Svg>
);

export const FmtHeading2 = (p: P) => (
  <Svg {...p}>
    <path d="M3.25 5.45v12.7M12.2 5.45v12.7M3.25 11.6h8.95" strokeWidth={1.95} />
    <path d="M15.95 12.02c.17-1.34 1.22-2.12 2.56-2.12 1.48 0 2.49.86 2.49 2.13 0 1.02-.53 1.71-1.52 2.59l-3.58 3.53h5.35" strokeWidth={1.6} />
  </Svg>
);

export const FmtHeading3 = (p: P) => (
  <Svg {...p}>
    <path d="M3.25 5.45v12.7M12.2 5.45v12.7M3.25 11.6h8.95" strokeWidth={1.95} />
    <path d="M15.9 11.47c.4-1.05 1.35-1.6 2.61-1.6 1.48 0 2.44.8 2.44 2.03 0 1.25-1.12 1.99-2.63 1.99h-.41m.41 0c1.75 0 2.88.74 2.88 2.13 0 1.43-1.13 2.33-2.78 2.33-1.33 0-2.36-.53-2.8-1.64" strokeWidth={1.6} />
  </Svg>
);

export const FmtBold = (p: P) => (
  <Svg {...p}>
    <path d="M6.16 5.16c0-.89.5-1.39 1.39-1.39h5.01c3.42 0 5.46 1.56 5.46 4.23a3.76 3.76 0 0 1-2.64 3.67v.1a4 4 0 0 1 3.43 4.03c0 2.97-2.21 4.6-5.99 4.6H7.55c-.89 0-1.39-.49-1.39-1.38Zm2.85.98v4.57h3.17c1.92 0 2.96-.82 2.96-2.33 0-1.47-1-2.24-2.82-2.24Zm0 6.78v5.11h3.67c2.13 0 3.19-.88 3.19-2.56 0-1.67-1.15-2.55-3.34-2.55Z" stroke="none" fill="currentColor" fillRule="evenodd" />
  </Svg>
);

export const FmtItalic = (p: P) => (
  <Svg {...p}>
    <path d="M10.1 4.65h8.05m-12.3 14.7h8.05" strokeWidth={1.8} />
    <path d="m14.37 4.9-4.74 14.2" strokeWidth={2.35} />
  </Svg>
);

export const FmtStrike = (p: P) => (
  <Svg {...p}>
    <path d="M17.13 7.49c-.51-2.07-2.49-3.18-5.15-3.18-2.96 0-4.98 1.48-4.98 3.63 0 1.91 1.37 2.89 4.86 3.85 3.65 1 5.31 1.8 5.31 4.08 0 2.27-2.12 3.85-5.29 3.85-2.88 0-5.05-1.23-5.57-3.52" strokeWidth={1.85} />
    <path d="M3.1 11.98h17.8" />
  </Svg>
);

export const FmtCode = (p: P) => (
  <Svg {...p}>
    <path d="M7.37 6.76 2.5 12l4.87 5.24m9.26-10.48L21.5 12l-4.87 5.24M14.1 4.52 9.9 19.48" />
  </Svg>
);

export const FmtChecklist = (p: P) => (
  <Svg {...p}>
    <path d="m2.97 6.97 1.89 1.9 3.67-4.12m3.74 2.29h8.46M12.27 16.72h8.46" />
    <rect x="3.25" y="14.04" width="5.3" height="5.3" rx="1.5" />
  </Svg>
);

export const FmtBullets = (p: P) => (
  <Svg {...p}>
    <path d="M9.25 5.45H21m-11.75 6.55H21M9.25 18.55H21" />
    <circle cx="4.26" cy="5.45" r="1.32" stroke="none" fill="currentColor" />
    <circle cx="4.26" cy="12" r="1.32" stroke="none" fill="currentColor" />
    <circle cx="4.26" cy="18.55" r="1.32" stroke="none" fill="currentColor" />
  </Svg>
);

export const FmtNumbers = (p: P) => (
  <Svg {...p}>
    <path d="M10.55 7.02H21M10.55 16.97H21" />
    <path d="M3.35 5.44 5.46 4.2v5.48m-1.63 0h3.23M3.06 15.56c.15-.97.96-1.59 2.03-1.59 1.13 0 1.92.68 1.92 1.68 0 .77-.52 1.4-1.34 2.09l-2.63 2.13h4.22" strokeWidth={1.48} />
  </Svg>
);

export const FmtQuote = (p: P) => (
  <Svg {...p}>
    <path d="M4.77 5.67h3.35c1.2 0 1.94.71 1.94 1.91v4.12c0 3.51-1.83 5.89-5.16 6.84a.66.66 0 0 1-.76-.96c1.36-1.9 1.83-2.81 1.93-4.57h-1.3a1.92 1.92 0 0 1-1.92-1.92V7.58c0-1.2.73-1.91 1.92-1.91Z" />
    <g transform="translate(10.98 0)">
      <path d="M4.77 5.67h3.35c1.2 0 1.94.71 1.94 1.91v4.12c0 3.51-1.83 5.89-5.16 6.84a.66.66 0 0 1-.76-.96c1.36-1.9 1.83-2.81 1.93-4.57h-1.3a1.92 1.92 0 0 1-1.92-1.92V7.58c0-1.2.73-1.91 1.92-1.91Z" />
    </g>
  </Svg>
);

export const FmtLink = (p: P) => (
  <Svg {...p}>
    <g transform="rotate(-40 12 12)">
      <path d="M10.12 8.18H6.24a3.82 3.82 0 0 0 0 7.64h3.88m3.76-7.64h3.88a3.82 3.82 0 0 1 0 7.64h-3.88M8.16 12h7.68" strokeWidth={1.78} />
    </g>
  </Svg>
);

export const FmtImage = (p: P) => (
  <Svg {...p}>
    <path d="M12.2 4.08H6.45a3.35 3.35 0 0 0-3.35 3.35v9.47a3.35 3.35 0 0 0 3.35 3.35h11.1a3.35 3.35 0 0 0 3.35-3.35v-5.38M3.74 18.78l6.18-5.85a2.18 2.18 0 0 1 2.97.03l1.8 1.79 1.25-1.15a1.95 1.95 0 0 1 2.69.11l2.2 2.34M18.36 2.89v5.89m-2.94-2.94h5.88" />
    <circle cx="7.65" cy="8.72" r="1.28" stroke="none" fill="currentColor" />
  </Svg>
);

export const FmtUndo = (p: P) => (
  <Svg {...p}>
    <path d="M9.3 4.55 3.7 9.67l5.6 5.15M4.2 9.67h8.39c4.84 0 7.11 2.06 7.11 5.54 0 2.32-1.35 4.06-3.22 4.94" strokeWidth={1.75} />
  </Svg>
);

/** Повторить — то же перо в зеркале, как у «ответить»/«переслать» в чате. */
export const FmtRedo = (p: P) => (
  <Svg {...p}>
    <g transform="translate(24 0) scale(-1 1)">
      <path d="M9.3 4.55 3.7 9.67l5.6 5.15M4.2 9.67h8.39c4.84 0 7.11 2.06 7.11 5.54 0 2.32-1.35 4.06-3.22 4.94" strokeWidth={1.75} />
    </g>
  </Svg>
);
