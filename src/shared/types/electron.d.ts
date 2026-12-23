export interface NotificationData {
  senderName?: string;
  title?: string;
  subtitle?: string;
  chatName?: string;
  message: string;
  avatar?: string;
  timestamp?: string | number;
  badge?: number;
  chatId?: string;
  messageId?: string;
  url?: string;
  kind?: 'message' | 'task' | 'event' | 'system';
  /** Сообщение адресовано текущему пользователю через @упоминание — не глушится мьютом чата. */
  mentioned?: boolean;
}

export interface WindowControls {
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<boolean>;
  /** Окно на весь экран (показ презентации); в старых сборках приложения может не быть. */
  setFullScreen?: (on: boolean) => Promise<boolean>;
  close: () => Promise<void>;
  isMaximized: () => Promise<boolean>;
  reload: () => Promise<void>;
  zoomIn: () => Promise<void>;
  zoomOut: () => Promise<void>;
  setZoom: (factor: number) => Promise<number | void>;
  getZoom: () => Promise<number>;
  onMaximizedChanged: (callback: (isMaximized: boolean) => void) => () => void;
}

export interface UpdaterStatus {
  /** downloading — идёт тихая загрузка; downloaded — готово; installing — перезапуск; updated — только что обновились. */
  state: 'downloading' | 'downloaded' | 'installing' | 'updated' | 'error';
  version?: string;
  percent?: number;
  message?: string;
}

/** Состояние окна встречи для свёрнутой полоски в главном окне Шара. */
export interface MeetingMiniState {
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

export interface SharDesktop {
  platform: string;
  appVersion?: string;
  assets: {
    logoSrc: string;
  };
  openExternal: (url: string) => Promise<void>;
  /** Скачать файл окном «Сохранить как» (в старых сборках приложения может не быть). */
  downloadFile?: (url: string, name: string) => Promise<{ saved: boolean; canceled?: boolean }>;
  /** Скачать несколько файлов в одну выбранную папку (папку спрашивают один раз). */
  downloadFilesToFolder?: (items: Array<{ url: string; name: string }>) => Promise<{ saved: number; failed: number; dir?: string; canceled?: boolean }>;
  /** Положить файлы в системный буфер обмена как файлы (Windows). Возвращает, сколько скопировано; 0 — не вышло. */
  copyFilesToClipboard?: (items: Array<{ url: string; name: string }>) => Promise<number>;
  /** Число чатов с непрочитанным — на кнопку приложения в панели задач и в трей. */
  setBadgeCount?: (count: number) => void;
  /** Загруженность ПК (CPU/RAM/VRAM) для индикатора в шапке Shar OS. */
  system?: {
    getLoad: () => Promise<{
      cpu: number | null;
      ram: number | null;
      vram: number | null;
      vramUsedMb?: number | null;
      vramTotalMb?: number | null;
    }>;
  };
  /** Громкость сигнала карточек уведомлений (их звук играет главный процесс). */
  notifications?: { setVolume: (volume: number) => void; getVolume: () => Promise<number> };
  windowControls: WindowControls;
  /** Управление компьютером агентом «Ядра» (desktop/electron/computer.cjs). */
  computer?: {
    get: () => Promise<{ enabled: boolean; deviceId: string; name: string; supported: boolean; stopKey: string; width: number; height: number }>;
    set: (on: boolean) => Promise<boolean>;
    run: (action: string, args: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; image?: string; width?: number; height?: number }>;
    onChanged: (cb: (data: { enabled: boolean }) => void) => () => void;
  };
  startup?: {
    get: () => Promise<{ supported: boolean; openAtLogin: boolean; preferred?: boolean }>;
    set: (openAtLogin: boolean) => Promise<{ supported: boolean; openAtLogin: boolean; preferred?: boolean }>;
  };
  showNotification: (data: NotificationData) => Promise<void>;
  onOpenChat: (callback: (chatId: string) => void) => () => void;
  onOpenRoute: (callback: (url: string) => void) => () => void;
  /** Новые сообщения, принятые главным процессом по прямому сокету. */
  onRealtimeEvent?: (callback: (event: { type: string; chatId?: string; [key: string]: unknown }) => void) => () => void;
  onRealtimePoke: (callback: (data: { chatId?: string | null; at?: number }) => void) => () => void;
  realtime?: {
    register: (userId: string) => Promise<boolean>;
    unregister: () => Promise<boolean>;
    setContext?: (ctx: { activeChatId: string; focused: boolean; lastInputAt: number }) => void;
    setAvatars?: (avatars: Record<string, string>) => void;
    setMutedChats?: (ids: string[]) => void;
  };
  /** Заметки на рабочем столе: отдельные окна (desktop/electron/sticky-notes.cjs). */
  sticky?: {
    /** kind — вид материала (note | document | table), width/height — размер окна (по умолчанию свой у каждого вида). */
    open: (noteId: string, point?: { x: number; y: number } | null, opts?: { kind?: string; width?: number; height?: number } | null) => Promise<{ ok: boolean }>;
    /** Это окно теперь показывает другой материал. focusedExisting — он уже открыт в другом окне, показано то. */
    switchTo: (noteId: string, kind?: string) => Promise<{ ok: boolean; focusedExisting?: boolean }>;
    close: (noteId?: string) => Promise<unknown>;
    forget: (noteId: string) => Promise<unknown>;
    setOnTop: (value?: boolean) => Promise<boolean>;
    minimize: () => Promise<unknown>;
    state: () => Promise<{ id: string; onTop: boolean; open: string[] }>;
    /** Показать главное окно; с адресом — открыть в нём этот раздел (например /office?kind=note&id=5). */
    focusMain: (url?: string) => Promise<unknown>;
  };
  call?: {
    onIslandUpdate?: (callback: (data: { state: string | null; callerName?: string } | null) => void) => () => void;
    islandAction: (action: 'answer' | 'reject' | 'hangup' | 'restore') => void;
  };
  /** Конференция (встреча) в отдельном окне Shar OS и её полоска в главном окне. */
  meeting?: {
    open: (token: string) => Promise<{ ok: boolean; focused?: boolean; busy?: boolean; error?: string }>;
    minimize: () => void;
    close: () => void;
    publishState?: (state: MeetingMiniState | null) => void;
    toggleMaximize?: () => void;
    restore?: () => void;
    miniAction?: (action: 'toggleMic' | 'chat' | 'leave' | 'restore') => void;
    miniState?: () => Promise<{ minimized: boolean; state?: MeetingMiniState | null }>;
    onCommand?: (callback: (action: 'toggleMic' | 'chat' | 'leave') => void) => (() => void) | void;
    onMinimized?: (callback: (state: MeetingMiniState | null) => void) => (() => void) | void;
    onRestored?: (callback: () => void) => (() => void) | void;
    onClosed?: (callback: () => void) => (() => void) | void;
    onState?: (callback: (state: MeetingMiniState | null) => void) => (() => void) | void;
  };
  updater?: {
    onStatus: (callback: (data: UpdaterStatus) => void) => () => void;
    install: () => Promise<void>;
  };
}

declare global {
  interface Window {
    sharDesktop?: SharDesktop;
  }
}

export {};
