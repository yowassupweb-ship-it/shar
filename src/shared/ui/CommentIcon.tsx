import type { SVGProps } from 'react';

/**
 * Значок комментариев (задачи и документы) — рисунок художника SHAR (comments.svg): контурная линия 1,65
 * на currentColor. Два облачка и строки внутри: первый — сам комментарий, второй — ответ на него.
 */
export function CommentIcon({ size = 18, ...rest }: SVGProps<SVGSVGElement> & { size?: number }) {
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
      <path d="M4.5 14.1A4.7 4.7 0 0 1 2.5 10.3V7.7A4.7 4.7 0 0 1 7.2 3h5.6a4.7 4.7 0 0 1 4.7 4.7v2.6a4.7 4.7 0 0 1-4.7 4.7H8.5l-4.8 3.1.8-4Z" />
      <path d="M19.7 9.4a4.5 4.5 0 0 1 1.8 3.6v1.8a4.5 4.5 0 0 1-1.7 3.5l.7 3-4.3-2.6h-3.1a4.5 4.5 0 0 1-3.2-1.3" />
      <path d="M6.3 8h7.4M6.3 11h4.9" />
    </svg>
  );
}
