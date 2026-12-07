import type { ComponentType, SVGProps } from 'react';
import type { Box } from './api';

/**
 * Значки папок почты — набор художника SHAR (SHAR-mail-v2): контурная линия 1,65 на currentColor.
 *
 * Цвет задаёт список папок (mail.css): обычные папки — акцентом, свои папки — приглушённым,
 * поэтому покраску в файле не держим. Одна толщина линии со значками разделов и меню сообщения.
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

/** Входящие: письмо падает в лоток. */
export const MailInboxIcon = (p: P) => (
  <Svg {...p}>
    <path d="M12 3.25v9.1m-3.73-3.7L12 12.4l3.73-3.75M3.05 11.45v5.16c0 2.47 1.21 3.59 3.65 3.59h10.6c2.44 0 3.65-1.12 3.65-3.59v-5.16M3.05 14.1h4.1c.88 0 1.1.38 1.58 1.06.66.94 1.62 1.34 3.27 1.34s2.61-.4 3.27-1.34c.48-.68.7-1.06 1.58-1.06h4.1" />
  </Svg>
);

/** Черновики: лист с загнутым углом и строками. */
export const MailDraftsIcon = (p: P) => (
  <Svg {...p}>
    <path d="M4.15 7.1c0-2.39 1.32-3.7 3.7-3.7h8.3c2.38 0 3.7 1.31 3.7 3.7v6.02c0 .98-.25 1.57-.96 2.28l-4.24 4.24c-.71.71-1.3.96-2.28.96H7.85c-2.38 0-3.7-1.31-3.7-3.7ZM13.2 20.38v-3.74a2.56 2.56 0 0 1 2.56-2.56h3.88M8.1 8.05h7.8M8.1 11.56h4.4" />
  </Svg>
);

/** Отправленные: конверт с «росчерком» письма наружу. */
export const MailSentIcon = (p: P) => (
  <Svg {...p}>
    <path d="M7.15 5.75h10.89c2.11 0 3.18 1.03 3.18 3.19v6.12c0 2.16-1.07 3.19-3.18 3.19H8.35a3.06 3.06 0 0 1-3.02-2.13M7.15 5.75l5.12 4.51c1.03.91 2.1.97 3.24.13l4.71-3.5M2.65 9.72h4.46m-5.06 3.3h3.47" />
  </Svg>
);

/** Спам: перечёркнутый круг. */
export const MailSpamIcon = (p: P) => (
  <Svg {...p}>
    <path d="M6.05 17.95 17.95 6.05" />
    <circle cx="12" cy="12" r="8.6" />
  </Svg>
);

/** Корзина: наклонённая, как у остальных «удалить» в Шаре. */
export const MailTrashIcon = (p: P) => (
  <Svg {...p}>
    <path d="M5.15 10.55l.7 6.78c.22 2.12 1.39 3.16 3.54 3.16h5.22c2.15 0 3.32-1.04 3.54-3.16l.79-8.04M3 8.14l17.53-3.4M7.61 7.22l-.13-.68c-.25-1.25.26-2.15 1.65-2.42l3.52-.68c1.39-.27 2.19.38 2.43 1.63l.13.68M10.15 12.17l.23 4.38m3.52-4.91-.26 4.91" />
  </Svg>
);

/** Архив: короб с полками. */
export const MailArchiveIcon = (p: P) => (
  <Svg {...p}>
    <path d="M8.1 3.42h7.8M5.54 6.59h12.92M9.7 13.55h4.6" />
    <rect x="3.06" y="9.8" width="17.88" height="10.8" rx="3.1" />
  </Svg>
);

/** Своя папка — «ящик» с письмом: её в наборе зовут mailboxes. */
export const MailBoxesIcon = (p: P) => (
  <Svg {...p}>
    <path d="M7.8 4.15h9.65a3.7 3.7 0 0 1 3.7 3.7v7.5M3.58 9.02l5.4 3.9a2.2 2.2 0 0 0 2.59 0l5.4-3.9" />
    <rect x="2.85" y="7.55" width="14.85" height="12.1" rx="2.85" />
  </Svg>
);

/** Значок по роли папки — тот же набор, что у художника; `folder` — своя папка ящика. */
export const BOX_ICON: Record<Box['role'], ComponentType<P>> = {
  inbox: MailInboxIcon,
  drafts: MailDraftsIcon,
  sent: MailSentIcon,
  junk: MailSpamIcon,
  trash: MailTrashIcon,
  archive: MailArchiveIcon,
  folder: MailBoxesIcon,
};
