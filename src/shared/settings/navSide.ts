import { create } from 'zustand';

/**
 * «Нижняя панель сбоку» — вариант каркаса: разделы уезжают в левую полосу на всю высоту.
 *
 * Настройка про место на экране, а не про человека: у телефона и широкого монитора она
 * разная, поэтому живёт только на этом устройстве (как тема), в профиль не уходит.
 * Состояние читается из localStorage при загрузке модуля — то есть до первой отрисовки
 * каркаса: иначе полоса успела бы мигнуть внизу и переехать влево.
 */

const KEY = 'shar.navSide';

function read(): boolean {
  try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
}

interface NavSideState { side: boolean }

export const useNavSide = create<NavSideState>(() => ({ side: read() }));

/** Включить/выключить и запомнить на устройстве. */
export function setNavSide(side: boolean) {
  try {
    if (side) localStorage.setItem(KEY, '1');
    else localStorage.removeItem(KEY);
  } catch { /* приватный режим — останется до перезагрузки */ }
  useNavSide.setState({ side });
}

// Ту же настройку переключили в другой вкладке — каркас должен перестроиться и там.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === KEY) useNavSide.setState({ side: read() });
  });
}
