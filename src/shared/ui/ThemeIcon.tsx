import type { SVGProps } from 'react';
import type { Palette } from '@/shared/theme/ThemeContext';

/**
 * Значки тем — набор художника SHAR (theme-icons): круг, залитый по-разному для каждой темы
 * (светлая — контур, серая и графитовая — половина, чёрная — залитый, «как в системе» — тонкая половина).
 *
 * Один компонент на все места, где человек выбирает тему: страница «Ещё», меню в списке чатов
 * и меню аватарки в нижней панели — раньше в каждом месте стояла своя картинка или значок lucide.
 */

export type ThemeChoice = Palette | 'system';

type P = SVGProps<SVGSVGElement> & { size?: number; palette: ThemeChoice };

export function ThemeIcon({ palette, size = 18, ...rest }: P) {
  const common = {
    xmlns: 'http://www.w3.org/2000/svg',
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.55,
    'aria-hidden': true as const,
    ...rest,
  };
  const circle = <circle cx="12" cy="12" r="8.5" />;

  if (palette === 'black') {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="8.5" fill="currentColor" stroke="none" />
        {circle}
      </svg>
    );
  }
  if (palette === 'graphite') {
    return (
      <svg {...common}>
        <path d="M12 3.5A8.5 8.5 0 0 1 12 20.5A5.3 8.5 0 0 1 12 3.5Z" fill="currentColor" stroke="none" />
        {circle}
      </svg>
    );
  }
  if (palette === 'gray') {
    return (
      <svg {...common}>
        <path d="M12 3.5A8.5 8.5 0 0 1 12 20.5A5.3 8.5 0 0 0 12 3.5Z" fill="currentColor" stroke="none" />
        {circle}
      </svg>
    );
  }
  if (palette === 'system') {
    return (
      <svg {...common}>
        <path d="M12 3.5A8.5 8.5 0 0 1 12 20.5Z" fill="currentColor" stroke="none" />
        {circle}
      </svg>
    );
  }
  return <svg {...common}>{circle}</svg>;
}
