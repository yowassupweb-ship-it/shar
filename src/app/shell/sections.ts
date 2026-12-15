import { paths } from '@/shared/navigation/routes';

/**
 * Разделы шара — один список на всё приложение. Нижнее меню (телефон) и
 * нижняя полоса (десктоп) строятся из него, поэтому новый раздел добавляется
 * здесь (и маршрутом в app/routes.tsx), а не в каждой раскладке отдельно.
 */

export type SectionId = 'chats' | 'tasks' | 'calendar' | 'contacts' | 'files' | 'mail' | 'office' | 'more';

export interface Section {
  id: SectionId;
  label: string;
  href: string;
}

export const SECTIONS: Section[] = [
  { id: 'chats', label: 'Чаты', href: paths.chats },
  { id: 'tasks', label: 'Задачи', href: paths.tasks },
  { id: 'calendar', label: 'Календарь', href: paths.calendar },
  { id: 'contacts', label: 'Контакты', href: paths.contacts },
  { id: 'files', label: 'Файлы', href: paths.files },
  { id: 'mail', label: 'Почта', href: paths.mail },
  { id: 'office', label: 'Офис', href: paths.office },
  { id: 'more', label: 'Ещё', href: paths.more },
];

/** Страницы вне меню и раздел, пункт которого они подсвечивают. */
const NESTED: Record<string, SectionId> = {
  [paths.settings]: 'more', [paths.admin]: 'more', [paths.utm]: 'more', [paths.leads]: 'more', [paths.social]: 'more', [paths.support]: 'more', [paths.core]: 'more', [paths.studio]: 'more', [paths.guide]: 'more',
  [paths.leadManagement]: 'more', [paths.leadSettings]: 'more',
};

export function sectionFor(pathname: string | null): Section {
  const nested = pathname ? NESTED[pathname] : undefined;
  return SECTIONS.find((s) => s.href === pathname || s.id === nested) || SECTIONS[0];
}
