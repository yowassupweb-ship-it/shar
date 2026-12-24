import type { SVGProps } from 'react';
import { BellIcon } from '@/shared/ui/BellIcon';

/**
 * Значки разделов настроек — набор художника SHAR (SHAR-settings): контурная линия 1,65 на currentColor.
 *
 * У художника два состояния — normal и active; здесь один рисунок: обычный цвет берёт плитка раздела,
 * открытый раздел подсвечивается ею же (settings.css, `.nst-nav-row[aria-current="page"] .nst-icon`).
 * Выход нарисован красным у художника — здесь цвет даёт строка «Выйти из аккаунта» (`nst-danger`).
 */

type P = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 17, children, ...rest }: P) {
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

/** Ядро — агенты: тот же атом, что на кнопке агента и в меню сообщения. */
export const SettingsAgentsIcon = (p: P) => (
  <Svg {...p}>
    <ellipse cx="12" cy="12" rx="10.55" ry="4.15" transform="rotate(-45 12 12)" />
    <ellipse cx="12" cy="12" rx="10.55" ry="4.15" transform="rotate(45 12 12)" />
    <circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none" />
  </Svg>
);

/** Внешний вид — глобус с затенённой половиной. */
export const SettingsAppearanceIcon = (p: P) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="8.8" />
    <path d="M12 3.2c4.86 0 4.86 8.8 0 8.8s-4.86 8.8 0 8.8" />
    <path d="M12 3.2a8.8 8.8 0 0 1 0 17.6c-4.86 0-4.86-8.8 0-8.8s4.86-8.8 0-8.8Z" fill="currentColor" fillOpacity={0.2} stroke="none" />
  </Svg>
);

/** Логин и пароль — ключ. */
export const SettingsCredentialsIcon = (p: P) => (
  <Svg {...p}>
    <path d="M10.75 10.03a5.39 5.39 0 1 1 3.4 3.4l-2.34 2.34H9.1v2.71H6.39v2.04h-3v-3.13Z" />
    <circle cx="16.9" cy="7.1" r="1.06" fill="currentColor" stroke="none" />
  </Svg>
);

/** Устройства — монитор и телефон. */
export const SettingsDevicesIcon = (p: P) => (
  <Svg {...p}>
    <path d="M11.18 16.25H5.44a2.8 2.8 0 0 1-2.79-2.8v-6.3a2.8 2.8 0 0 1 2.79-2.8h10.64a2.8 2.8 0 0 1 2.8 2.8M9.4 16.25l-.8 3.4m-2.32 0h5.04" />
    <rect x="13.95" y="9.85" width="7.4" height="10.8" rx="1.95" />
    <path d="M16.97 18.08h1.36" />
  </Svg>
);

/** Выйти — стрелка из двери. */
export const SettingsLogoutIcon = (p: P) => (
  <Svg {...p}>
    <path d="M14.45 6.67V5.8a2.6 2.6 0 0 0-2.6-2.6H6.17a2.82 2.82 0 0 0-2.82 2.82v11.96a2.82 2.82 0 0 0 2.82 2.82h5.68a2.6 2.6 0 0 0 2.6-2.6v-.87M9.65 12h11.2m-4.12-4.12L20.85 12l-4.12 4.12" />
  </Svg>
);

/** MCP — разъём. */
export const SettingsMcpIcon = (p: P) => (
  <Svg {...p}>
    <g transform="rotate(41 12 12)">
      <path d="M9.32 2.02v5.03m5.36-5.03v5.03m-9 0h12.64M6.78 7.05v3.58a5.22 5.22 0 0 0 10.44 0V7.05M12 15.85v2.28c0 2.38 1.37 3.6 3.45 3.6" />
    </g>
  </Svg>
);

/** Разделы в меню — четыре плитки. */
export const SettingsMenuIcon = (p: P) => (
  <Svg {...p}>
    <rect x="3.55" y="3.55" width="6.6" height="6.6" rx="2.1" />
    <rect x="13.85" y="3.55" width="6.6" height="6.6" rx="2.1" />
    <rect x="3.55" y="13.85" width="6.6" height="6.6" rx="2.1" />
    <rect x="13.85" y="13.85" width="6.6" height="6.6" rx="2.1" />
  </Svg>
);

/** Уведомления — колокол. */
export const SettingsNotificationsIcon = (p: P) => (
  <Svg {...p}>
    <path d="M12 3.3c-3.64 0-5.93 2.57-6.07 6.26-.08 2.09-.59 3.56-1.74 5.07-1.08 1.41-.41 2.75 1.4 2.75h12.82c1.81 0 2.48-1.34 1.4-2.75-1.15-1.51-1.66-2.98-1.74-5.07C17.93 5.87 15.64 3.3 12 3.3ZM9.78 20.07a2.91 2.91 0 0 0 4.44 0" />
  </Svg>
);

/** Профиль — человек. */
export const SettingsProfileIcon = (p: P) => (
  <Svg {...p}>
    <circle cx="12" cy="7.25" r="3.65" />
    <path d="M12 20.1H6.35c-1.76 0-2.42-.97-1.88-2.49.94-2.63 3.64-4.23 7.53-4.23s6.59 1.6 7.53 4.23c.54 1.52-.12 2.49-1.88 2.49Z" />
  </Svg>
);

/** Звуки — динамик с волнами. */
export const SettingsSoundsIcon = (p: P) => (
  <Svg {...p}>
    <path d="M4.54 8.83H7l4.03-3.68c.71-.64 1.67-.26 1.67.76v12.18c0 1.02-.96 1.4-1.67.76L7 15.17H4.54c-1.18 0-1.84-.69-1.84-1.9v-2.54c0-1.21.66-1.9 1.84-1.9ZM16.26 8.81a4.71 4.71 0 0 1 0 6.38M18.79 6.2a8.38 8.38 0 0 1 0 11.6" />
  </Svg>
);
