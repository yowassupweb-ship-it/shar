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
  syncControls: (data: { muted: boolean; cameraOff: boolean; reconnecting: boolean; poor: boolean } | { voiceLevel: number }) => void;
  updateCallerInfo: (data: Partial<DesktopCallData>) => void;
}

export function callDesktop(): DesktopCallBridge | null {
  const api = (window as unknown as { sharDesktop?: { call?: DesktopCallBridge } }).sharDesktop?.call;
  return api && typeof api.open === 'function' ? api : null;
}

/** Состояние окна встречи для свёрнутой полоски в главном окне Шара. */
export interface DesktopMeetingMiniState {
  token: string;
  title: string;
  statusText?: string;
  statusTone?: 'ok' | 'warn' | 'error';
  participants?: number;
  micOn?: boolean;
  micBusy?: boolean;
  chatUnread?: number;
  startedAt?: number | null;
}

export type DesktopMeetingCommand = 'toggleMic' | 'chat' | 'leave';

export interface DesktopMeetingBridge {
  open: (token: string) => Promise<{ ok: boolean; focused?: boolean; busy?: boolean; error?: string }>;
  minimize: () => void;
  close: () => void;
  /** Окно встречи → главный процесс: текущее состояние для полоски в Шаре. */
  publishState?: (state: DesktopMeetingMiniState | null) => void;
  /** Двойной клик по шапке безрамочного окна встречи: развернуть/восстановить. */
  toggleMaximize?: () => void;
  /** Главное окно: развернуть скрытое окно встречи из полоски. */
  restore?: () => void;
  /** Главное окно: действие из полоски (микрофон, чат, выход). */
  miniAction?: (action: DesktopMeetingCommand | 'restore') => void;
  /** Полоска после перезагрузки главного окна: свёрнут ли звонок и с каким состоянием. */
  miniState?: () => Promise<{ minimized: boolean; state?: DesktopMeetingMiniState | null }>;
  onCommand?: (callback: (action: DesktopMeetingCommand) => void) => (() => void) | void;
  onMinimized?: (callback: (state: DesktopMeetingMiniState | null) => void) => (() => void) | void;
  onRestored?: (callback: () => void) => (() => void) | void;
  onClosed?: (callback: () => void) => (() => void) | void;
  onState?: (callback: (state: DesktopMeetingMiniState | null) => void) => (() => void) | void;
}

/**
 * Мост к отдельному окну конференции в Shar OS. Встреча целиком живёт в этом
 * окне (WebRTC, звук, чат), а главное окно только открывает её и показывает
 * свёрнутую полоску, когда звонок убран в Шар. В браузере моста нет — там
 * встреча, как и раньше, открывается поверх разделов Шара.
 */
export function meetingDesktop(): DesktopMeetingBridge | null {
  const api = (window as unknown as { sharDesktop?: { meeting?: DesktopMeetingBridge } }).sharDesktop?.meeting;
  return api && typeof api.open === 'function' ? api : null;
}

/** Относительный путь аватара → абсолютный, иначе file:// его не найдёт. */
export function absoluteUrl(url?: string): string | undefined {
  if (!url) return undefined;
  if (/^(https?:|data:|blob:|file:)/.test(url)) return url;
  return `${window.location.origin}${url.startsWith('/') ? '' : '/'}${url}`;
}
