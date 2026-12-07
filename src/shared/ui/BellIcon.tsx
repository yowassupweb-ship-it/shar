import type { SVGProps } from 'react';

/**
 * Колокол уведомлений — рисунок из набора настроек SHAR, вынесен в shared: он нужен и разделам настроек,
 * и ленте уведомлений в чатах, а feature не может брать значок у другой feature напрямую.
 */
export function BellIcon({ size = 18, ...rest }: SVGProps<SVGSVGElement> & { size?: number }) {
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
      <path d="M12 3.3c-3.64 0-5.93 2.57-6.07 6.26-.08 2.09-.59 3.56-1.74 5.07-1.08 1.41-.41 2.75 1.4 2.75h12.82c1.81 0 2.48-1.34 1.4-2.75-1.15-1.51-1.66-2.98-1.74-5.07C17.93 5.87 15.64 3.3 12 3.3ZM9.78 20.07a2.91 2.91 0 0 0 4.44 0" />
    </svg>
  );
}
