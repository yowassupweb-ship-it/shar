import type { SVGProps } from 'react';

/**
 * Лупа — общий значок поиска для всего Шара: строка поиска в разделах, «Поиск по Шару», поиск в списках.
 * Рисунок художника (search.svg): окружность и ручка, линия 1,8 — как у контурных значков шапок.
 * Раньше в каждом месте стояла своя лупа из lucide — теперь одна на всё приложение.
 */
export function SearchIcon({ size = 18, ...rest }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <circle cx="10.5" cy="10.5" r="6.8" />
      <path d="M15.3 15.3 20.2 20.2" />
    </svg>
  );
}
