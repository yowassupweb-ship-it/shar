import type { LucideIcon } from 'lucide-react';
import { SearchIcon } from '@/shared/ui/SearchIcon';
import { ToolSupport } from '@/shared/ui/ToolGlyphs';
import { ToolAdmin, ToolCore, ToolGuide, ToolLeadManagement, ToolLeads, ToolSettings, ToolSocial, ToolStudio, ToolUtm } from './toolIcons';
import { paths } from '@/shared/navigation/routes';

/**
 * Инструменты раздела «Ещё» — только те, что переписаны в v2 (остальные
 * инструменты старого фронта сюда не переносятся). Права — как раньше:
 *  - админ видит всё;
 *  - adminOnly — только админ;
 *  - standard — всем;
 *  - остальное — тем, кому выдан (user.enabledTools).
 */

export interface Tool {
  id: string;
  name: string;
  /** Одна строка о том, зачем инструмент, — для поиска и подсказки. */
  hint: string;
  href: string;
  icon: LucideIcon;
  /** Два цвета плашки — как у иконок приложений macOS. */
  tint: [string, string];
  external?: boolean;
  /** Открывается вместе с доступом к другому инструменту (id): отдельной выдачи нет — «идёт из коробки». */
  via?: string;
  standard?: boolean;
  adminOnly?: boolean;
  /** Только в браузере: в приложении Шара свой вход (Ctrl+K, кнопка в шапке). */
  browserOnly?: boolean;
}

export const TOOLS: Tool[] = [
  // Открывает окно поиска (Ctrl+K), а не страницу: на телефоне это единственный вход в него.
  { id: 'spotlight', name: 'Поиск', hint: 'Поиск по всему Шару: чаты, люди, файлы, история', href: '#search', icon: SearchIcon as unknown as LucideIcon, tint: ['#7dd3fc', '#2563eb'], standard: true, browserOnly: true },
  { id: 'utm-generator', name: 'Генератор UTM', hint: 'Ссылки с метками для рекламы', href: paths.utm, icon: ToolUtm as unknown as LucideIcon, tint: ['#e879f9', '#db2777'] },
  { id: 'site-leads', name: 'Заявки', hint: 'Входящие обращения, ответственные и статусы', href: paths.leads, icon: ToolLeads as unknown as LucideIcon, tint: ['#5eead4', '#0f766e'] },
  { id: 'manage-leads', name: 'Управление заявками', hint: 'Календарь назначений, источники и очередь', href: paths.leadManagement, icon: ToolLeadManagement as unknown as LucideIcon, tint: ['#5eead4', '#0f766e'] },
  // Доступ к «Техподдержке» — у всех, кому открыты «Заявки»: отдельно не выдаётся.
  { id: 'support', name: 'Техподдержка', hint: 'Обращения туристов: авторизация, интерфейс, доступность сайта', href: paths.support, icon: ToolSupport as unknown as LucideIcon, tint: ['#fdba74', '#ea580c'], via: 'site-leads' },
  { id: 'social', name: 'Соцсети', hint: 'Сообщения и комментарии из ВКонтакте и MAX — ответ из Шара', href: paths.social, icon: ToolSocial as unknown as LucideIcon, tint: ['#7dd3fc', '#0284c7'] },
  // Чат с агентами. Не стандартный и не только для админа: админ видит сразу, остальным выдаёт админ (enabledTools).
  { id: 'core', name: 'Ядро', hint: 'Чат с агентами Шара: задачи, документы, ответы с ходом работы', href: paths.core, icon: ToolCore as unknown as LucideIcon, tint: ['#a78bfa', '#4f46e5'] },
  // Студия картинок: рисование, галерея, референсы; доступ тот же, что у «Ядра» (via), отдельно не выдаётся.
  { id: 'studio', name: 'Студия', hint: 'Картинки: рисование, галерея, референсы, оценки — агенты учатся на них', href: paths.studio, icon: ToolStudio as unknown as LucideIcon, tint: ['#f9a8d4', '#c026d3'], via: 'core' },
  { id: 'how-to-shar', name: 'Инструкция', hint: 'Как работать в Шаре', href: paths.guide, icon: ToolGuide as unknown as LucideIcon, tint: ['#a3e635', '#059669'], standard: true },
  { id: 'admin', name: 'Админка', hint: 'Пользователи, права, система', href: paths.admin, icon: ToolAdmin as unknown as LucideIcon, tint: ['#fbbf24', '#ea580c'], adminOnly: true },
  { id: 'settings', name: 'Настройки', hint: 'Профиль, уведомления, внешний вид', href: paths.settings, icon: ToolSettings as unknown as LucideIcon, tint: ['#9ca3af', '#475569'], standard: true },
];

/** Инструменты, доступ к которым выдаёт админ (не стандартные и не только для админа). */
export const GRANTABLE_TOOLS = TOOLS.filter((t) => !t.standard && !t.adminOnly && !t.via);

export interface Account { role?: string; enabledTools?: string[]; pinnedTools?: string[] }

export function availableTools(user: Account | null): Tool[] {
  const admin = user?.role === 'admin';
  const granted = new Set(user?.enabledTools || []);
  const app = typeof window !== 'undefined' && Boolean((window as unknown as { sharDesktop?: unknown }).sharDesktop);
  if (granted.has('manage-leads')) granted.add('site-leads');
  return TOOLS.filter((t) => !(app && t.browserOnly)).filter((t) => admin || (!t.adminOnly && (t.standard || granted.has(t.id) || (t.via !== undefined && granted.has(t.via)))));
}
