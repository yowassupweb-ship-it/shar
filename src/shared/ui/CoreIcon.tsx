import { forwardRef, type SVGProps } from 'react';
import { Atom, type LucideIcon, type LucideProps } from 'lucide-react';

const SRC = '/icons/nav-v2/core.png?v=8';

/**
 * Знак «Ядра» (агенты Шара) — объёмный атом, та же картинка, что на кнопке «Агент» в нижней панели.
 * Встаёт везде вместо значка lucide (те же size и className). Плитки с цветной подложкой (Ещё, Настройки, поиск,
 * нижнее меню) для него подложку не рисуют — см. isImageIcon: картинка сама и есть плитка.
 */
const CoreImage = forwardRef<SVGSVGElement, LucideProps>(function CoreIcon({ size = 24, className }, _ref) {
  // Атом круглый и светится по краям — в квадрате значка он кажется мельче линейных иконок. Рисуем крупнее,
  // а лишнее съедаем отрицательным полем: место в строке остаётся прежним, соседи не сдвигаются.
  const px = Number(size) || 24;
  const big = Math.round(px * (px <= 24 ? 1.3 : 0.92));
  const pull = (px - big) / 2;
  return <img className={className ? `nx-core-icon ${className}` : 'nx-core-icon'} src={SRC} alt="" aria-hidden="true" width={big} height={big} style={{ margin: pull }} draggable={false} />;
});

export const CoreIcon = CoreImage as unknown as LucideIcon;

/** Значок — картинка, а не линия: плитке не нужна цветная подложка, картинка встаёт во весь её размер. */
export const isImageIcon = (icon: unknown): boolean => icon === CoreIcon || IMAGE_ICONS.has(icon);

const IMAGE_ICONS = new Set<unknown>();

/** Объёмный значок инструмента из картинки (public/icons/tool-icons) — встаёт вместо lucide с теми же size и className. */
function imageIcon(src: string, name: string, scale = 1): LucideIcon {
  const Icon = forwardRef<SVGSVGElement, LucideProps>(function ToolImage({ size = 24, className }, _ref) {
    // scale — для картинок, что в квадрате выглядят мельче соседей: рисуем крупнее, место в строке прежнее.
    const px = Number(size) || 24;
    const big = Math.round(px * scale);
    const pull = (px - big) / 2;
    return <img className={className ? `nx-core-icon ${className}` : 'nx-core-icon'} src={src} alt="" aria-hidden="true" width={big} height={big} style={pull ? { margin: pull } : undefined} draggable={false} />;
  });
  Icon.displayName = name;
  const icon = Icon as unknown as LucideIcon;
  IMAGE_ICONS.add(icon);
  return icon;
}

const V = '?v=1';
export const SearchToolIcon = imageIcon(`/icons/tool-icons/search.png${V}`, 'SearchToolIcon');
export const UtmToolIcon = imageIcon(`/icons/tool-icons/utm-gen.png${V}`, 'UtmToolIcon');
export const LeadsToolIcon = imageIcon(`/icons/tool-icons/zayavki.png${V}`, 'LeadsToolIcon', 1.15);
export const LeadManagementToolIcon = imageIcon(`/icons/tool-icons/manage-leads.png${V}`, 'LeadManagementToolIcon');
export const SocialToolIcon = imageIcon(`/icons/tool-icons/social.png${V}`, 'SocialToolIcon', 1.15);
export const StudioToolIcon = imageIcon(`/icons/tool-icons/studio.png${V}`, 'StudioToolIcon');
export const GuideToolIcon = imageIcon(`/icons/tool-icons/instructions.png${V}`, 'GuideToolIcon');
export const AdminToolIcon = imageIcon(`/icons/tool-icons/admin.png${V}`, 'AdminToolIcon');
export const SettingsToolIcon = imageIcon(`/icons/tool-icons/settings.png${V}`, 'SettingsToolIcon');

// Разделы настроек (public/icons/settings-icons, 128 px).
const S = (name: string, label: string) => imageIcon(`/icons/settings-icons/${name}.png${V}`, label);
export const SettingsIcons = {
  profile: S('profile', 'ProfileIcon'),
  account: S('login', 'LoginIcon'),
  devices: S('devices', 'DevicesIcon'),
  appearance: S('visual', 'VisualIcon'),
  sounds: S('sound', 'SoundIcon'),
  notifications: S('notifications', 'NotificationsIcon'),
  sections: S('menu-parts', 'MenuPartsIcon'),
  mcp: S('mcp', 'McpIcon'),
  exit: S('exit', 'ExitIcon'),
};

/** Мини-версия знака «Ядра» — линейный атом: пункты меню, мелкие кнопки и подписи, где объёмная картинка не к месту. */
export const CoreMini: LucideIcon = Atom;

/**
 * Тот же атом, но своим контуром: в нижней панели рядом с контурными значками разделов объёмная картинка
 * выглядела инородно. Цвет — currentColor, поэтому кнопка «Агент» красит его как текст (и акцентом, когда открыта).
 */
export function CoreContour({ size = 16, ...rest }: SVGProps<SVGSVGElement> & { size?: number }) {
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
      <ellipse cx="12" cy="12" rx="10.55" ry="4.15" transform="rotate(-45 12 12)" />
      <ellipse cx="12" cy="12" rx="10.55" ry="4.15" transform="rotate(45 12 12)" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none" />
    </svg>
  );
}
