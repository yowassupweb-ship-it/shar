import { create } from 'zustand';

/**
 * «Ядро» как выдвижная панель справа: открыта ли, какой ширины и какой чат в ней открыт.
 * Живёт над разделами (AppShell), поэтому переписка не пропадает при переходе между ними.
 * Всё помним на устройстве — панель открывается там же, где её закрыли.
 */

const KEY = 'nx:core-panel';
export const PANEL_MIN = 360;
export const PANEL_DEFAULT = 440;

interface Saved { open: boolean; width: number; thread: string | null }

function read(): Saved {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || 'null') as Partial<Saved> | null;
    return { open: raw?.open === true, width: Number(raw?.width) || PANEL_DEFAULT, thread: typeof raw?.thread === 'string' ? raw.thread : null };
  } catch {
    return { open: false, width: PANEL_DEFAULT, thread: null };
  }
}

/** Разовая команда. При повторном открытии Шара не уводим пользователя к старой версии. */
export interface PanelTarget { messageId: string; fallbackId?: string }
export const useCorePanel = create<Saved & { target: PanelTarget | null }>(() => ({ ...read(), target: null }));

useCorePanel.subscribe((s) => {
  try { localStorage.setItem(KEY, JSON.stringify({ open: s.open, width: s.width, thread: s.thread })); } catch { /* приватный режим */ }
});

export const toggleCorePanel = () => useCorePanel.setState((s) => ({ open: !s.open, target: null }));
export const closeCorePanel = () => useCorePanel.setState({ open: false, target: null });
export const setCorePanelThread = (thread: string | null) => useCorePanel.setState({ thread, target: null });
/** Открыть «Ядро» сразу на нужном чате — боковая панель, не переход на экран. */
export const openCorePanel = (thread?: string | null, target?: PanelTarget) =>
  useCorePanel.setState((s) => ({ open: true, thread: thread === undefined ? s.thread : thread, target: target ? { ...target } : null }));

export function finishPanelJump(target: PanelTarget) {
  if (useCorePanel.getState().target === target) useCorePanel.setState({ target: null });
}

/** Ширина: не уже PANEL_MIN и не шире 60% окна — разделу слева должно остаться место. */
export function setCorePanelWidth(width: number) {
  const max = Math.max(PANEL_MIN, Math.round(window.innerWidth * 0.6));
  useCorePanel.setState({ width: Math.min(max, Math.max(PANEL_MIN, Math.round(width))) });
}
