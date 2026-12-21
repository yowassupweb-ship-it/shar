/**
 * Мост к отдельному окну звонка в Shar OS.
 *
 * Звук и WebRTC остаются в главном окне, а окно звонка — только его лицо:
 * показывает имя, таймер и кнопки. В обычном браузере моста нет, и звонок
 * рисуется карточкой прямо в приложении.
 */

export interface DesktopCallData {
  callerName: string;
  callerInitials: string;
  /** Аватар должен быть абсолютным: call.html живёт на file://. */
  callerAvatar?: string;
  callType: 'audio' | 'video';
  direction: 'incoming' | 'outgoing';
}

export interface DesktopCallAction {
  type: 'answer' | 'reject' | 'cancel' | 'hangup' | 'closed' | 'mute' | 'video';
  value?: boolean;
}

export interface DesktopIslandState {
  state: 'ringing-in' | 'ringing-out' | 'active' | null;
  callerName?: string;
  callerInitials?: string;
  callType?: 'audio' | 'video';
}

export interface DesktopCallBridge {
  open: (data: DesktopCallData) => Promise<boolean>;
  onAction: (callback: (action: DesktopCallAction) => void) => (() => void) | void;
  updateState: (state: 'connected' | 'idle') => void;
  onIslandUpdate: (callback: (data: DesktopIslandState | null) => void) => (() => void) | void;
  islandAction: (action: 'answer' | 'reject' | 'hangup' | 'restore') => void;
  restore: () => void;
  syncControls: (data: { muted: boolean; cameraOff: boolean; reconnecting: boolean; poor: boolean }) => void;
  updateCallerInfo: (data: Partial<DesktopCallData>) => void;
}

export function callDesktop(): DesktopCallBridge | null {
  const api = (window as unknown as { sharDesktop?: { call?: DesktopCallBridge } }).sharDesktop?.call;
  return api && typeof api.open === 'function' ? api : null;
}

/** Относительный путь аватара → абсолютный, иначе file:// его не найдёт. */
export function absoluteUrl(url?: string): string | undefined {
  if (!url) return undefined;
  if (/^(https?:|data:|blob:|file:)/.test(url)) return url;
  return `${window.location.origin}${url.startsWith('/') ? '' : '/'}${url}`;
}
