import { useLayoutEffect, type RefObject } from 'react';

// Только в этом окне, отдельно для каждого аккаунта. Ссылки, уведомления и
// кнопка «Назад» открывают свой адрес напрямую, минуя память пунктов меню.
const destinations = new Map<string, string>();
const positions = new Map<string, number>();

export function useSectionDestination(userId: string, section: string, url: string) {
  useLayoutEffect(() => {
    if (!userId || document.documentElement.dataset.platform !== 'electron') return;
    const key = userId + ':' + section;
    if (url === section) destinations.delete(key);
    else destinations.set(key, url);
  }, [userId, section, url]);
}

export function sectionDestination(userId: string | undefined, section: string) {
  return (userId && destinations.get(userId + ':' + section)) || section;
}

/** Сохраняем прокрутку до снятия ref. Скелетон и скрытая панель не затирают живую позицию. */
export function useScrollMemory(ref: RefObject<HTMLElement | null>, key: string, ready = true) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !ready || !key) return;
    el.scrollTop = positions.get(key) ?? 0;
    return () => {
      if (!el.clientHeight) return;
      positions.delete(key);
      positions.set(key, el.scrollTop);
      if (positions.size > 80) positions.delete(positions.keys().next().value!);
    };
  }, [ref, key, ready]);
  return positions.get(key) ?? 0;
}
