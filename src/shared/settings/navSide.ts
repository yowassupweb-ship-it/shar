import { create } from 'zustand';

/**
 * «Нижняя панель сбоку» — вариант каркаса: разделы уезжают в левую полосу на всю высоту.
 *
 * Настройка про место на экране, а не про человека: у телефона и широкого монитора она
 * разная, поэтому живёт только на этом устройстве (как тема), в профиль не уходит.
 * Состояние читается из localStorage при загрузке модуля — то есть до первой отрисовки
 * каркаса: иначе полоса успела бы мигнуть внизу и переехать влево.
 *
 * Вторая настройка — подписи значков в этой полосе. По умолчанию выключены: узкая полоса
 * в 40px отнимает у раздела минимум места, а названия и так всплывают при наведении.
 * Включили — полоса становится чуть шире (72px), подпись встаёт под значком. Это тоже
 * только про место на экране, поэтому тоже помнится на устройстве.
 */

const KEY = 'shar.navSide';
const LABELS_KEY = 'shar.navSideLabels';

function readSide(): boolean {
  try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
}

function readLabels(): boolean {
  try { return localStorage.getItem(LABELS_KEY) === '1'; } catch { return false; }
}

interface NavSideState { side: boolean; labels: boolean }

export const useNavSide = create<NavSideState>(() => ({ side: readSide(), labels: readLabels() }));

/** Включить/выключить полосу сбоку и запомнить на устройстве. */
export function setNavSide(side: boolean) {
  try {
    if (side) localStorage.setItem(KEY, '1');
    else localStorage.removeItem(KEY);
  } catch { /* приватный режим — останется до перезагрузки */ }
  useNavSide.setState({ side });
}

/**
 * Показывать в полосе подписи значков. Значение хранится и тогда, когда полоса выключена:
 * человек может вернуть раскладку с прежним видом, не настраивая её заново.
 */
export function setNavSideLabels(labels: boolean) {
  try {
    if (labels) localStorage.setItem(LABELS_KEY, '1');
    else localStorage.removeItem(LABELS_KEY);
  } catch { /* приватный режим — останется до перезагрузки */ }
  useNavSide.setState({ labels });
}

// Ту же настройку переключили в другой вкладке — каркас должен перестроиться и там.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === KEY) useNavSide.setState({ side: readSide() });
    if (e.key === LABELS_KEY) useNavSide.setState({ labels: readLabels() });
  });
}
