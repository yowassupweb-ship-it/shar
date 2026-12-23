import { create } from 'zustand';
import { showToast } from '@/shared/ui/Toast';
import { MeetingConnection, type MeetingStatusTone } from './meetingRoom';
import { meetingApi, type MeetingChatMessage, type MeetingCursor, type MeetingJoin, type MeetingParticipant } from './meetingApi';
import { meetingDesktop } from './desktop';
import {
  applySinkToAll, canSelectSink, getAudioOutputsInfo, isIOSDevice, primeIOSAudioCompanion, refreshAudioOutputs,
  resetAudioRoute, resumeAudioPlayback, routeTargetForSpeaker, type AudioOutputsInfo,
} from './audioRoute';

export interface MeetingStatus {
  text: string;
  tone: MeetingStatusTone;
}

interface MeetingStoreState {
  token: string;
  session: MeetingJoin | null;
  joining: boolean;
  participants: MeetingParticipant[];
  audio: Record<string, MediaStream>;
  video: Record<string, MediaStream>;
  /** Курсоры зрителей на демонстрации экрана (по id участника). */
  cursors: Record<string, MeetingCursor>;
  messages: MeetingChatMessage[];
  chatOpen: boolean;
  chatUnread: number;
  micOn: boolean;
  micBusy: boolean;
  micIssue: string;
  screenOn: boolean;
  screenBusy: boolean;
  screenStream: MediaStream | null;
  speakerOn: boolean;
  outputId: string | null;
  status: MeetingStatus;
  minimized: boolean;
  startedAt: number | null;
  leftReason: string;
}

interface MeetingStoreActions {
  startMeeting: (session: MeetingJoin, withMic: boolean, options?: { minimized?: boolean }) => Promise<void>;
  leaveMeeting: () => void;
  toggleMinimized: (value?: boolean) => void;
  toggleMic: () => Promise<void>;
  toggleScreen: () => Promise<void>;
  toggleSpeaker: () => Promise<void>;
  sendMessage: (text: string) => Promise<MeetingChatMessage>;
  setChatOpen: (open: boolean) => void;
  resumeAfterWake: () => void;
}

const INITIAL = {
  token: '',
  session: null as MeetingJoin | null,
  joining: false,
  participants: [] as MeetingParticipant[],
  audio: {} as Record<string, MediaStream>,
  video: {} as Record<string, MediaStream>,
  cursors: {} as Record<string, MeetingCursor>,
  messages: [] as MeetingChatMessage[],
  chatOpen: false,
  chatUnread: 0,
  micOn: false,
  micBusy: false,
  micIssue: '',
  screenOn: false,
  screenBusy: false,
  screenStream: null as MediaStream | null,
  speakerOn: false,
  outputId: null as string | null,
  status: { text: 'Подключаемся…', tone: 'warn' } as MeetingStatus,
  minimized: false,
  startedAt: null as number | null,
  leftReason: '',
};

let connection: MeetingConnection | null = null;
let micWanted = false;
let speakerWanted = false;
let wakeListenersAttached = false;

function mergeMessages(current: MeetingChatMessage[], incoming: MeetingChatMessage[]): { messages: MeetingChatMessage[]; added: number } {
  const seen = new Set(current.map((m) => m.id));
  const added = incoming.filter((m) => m && m.id && !seen.has(m.id));
  if (!added.length) return { messages: current, added: 0 };
  const next = [...current, ...added].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  return { messages: next.slice(-250), added: added.length };
}

function detachWakeListeners() {
  if (!wakeListenersAttached || typeof window === 'undefined') return;
  wakeListenersAttached = false;
  document.removeEventListener('visibilitychange', onWakeEvent);
  window.removeEventListener('pageshow', onWakeEvent);
  window.removeEventListener('focus', onWakeEvent);
  window.removeEventListener('online', onWakeEvent);
  window.removeEventListener('pointerdown', onGestureEvent, true);
  window.removeEventListener('keydown', onGestureEvent, true);
  window.removeEventListener('beforeunload', onMeetingUnload);
  navigator.mediaDevices?.removeEventListener?.('devicechange', onMeetingDeviceChange);
}

function onMeetingUnload() {
  const st = useMeetingStore.getState();
  if (!st.session) return;
  void meetingApi.leave(st.token, st.session.participant.id, st.session.participant.secret, true);
}

function onWakeEvent() {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  useMeetingStore.getState().resumeAfterWake();
}

/** На iPhone setSinkId работает только внутри жеста: если звук участников появился позже — донастраиваем ушной динамик. */
function onGestureEvent() {
  const st = useMeetingStore.getState();
  if (!st.session || st.speakerOn || !isIOSDevice() || !canSelectSink()) return;
  const info = getAudioOutputsInfo();
  if (!info.outputs.length) return;
  const target = routeTargetForSpeaker(false, info);
  if (st.outputId !== target.outputId) useMeetingStore.setState({ outputId: target.outputId });
  void applySinkToAll(target.sinkId, true);
}

function onMeetingDeviceChange() {
  void refreshAudioOutputs().then(() => {
    const st = useMeetingStore.getState();
    if (!st.session) return;
    if (st.speakerOn && canSelectSink()) {
      const target = routeTargetForSpeaker(true, getAudioOutputsInfo());
      void applySinkToAll(target.sinkId, true);
    }
  });
}

function attachWakeListeners() {
  if (wakeListenersAttached || typeof window === 'undefined') return;
  wakeListenersAttached = true;
  document.addEventListener('visibilitychange', onWakeEvent);
  window.addEventListener('pageshow', onWakeEvent);
  window.addEventListener('focus', onWakeEvent);
  window.addEventListener('online', onWakeEvent);
  window.addEventListener('pointerdown', onGestureEvent, true);
  window.addEventListener('keydown', onGestureEvent, true);
  window.addEventListener('beforeunload', onMeetingUnload);
  navigator.mediaDevices?.addEventListener?.('devicechange', onMeetingDeviceChange);
}

function mapStream(
  previous: Record<string, MediaStream>,
  participantId: string,
  stream: MediaStream | null,
): Record<string, MediaStream> {
  const next = { ...previous };
  if (stream) next[participantId] = stream;
  else delete next[participantId];
  return next;
}

export const useMeetingStore = create<MeetingStoreState & MeetingStoreActions>((set, get) => ({
  ...INITIAL,

  startMeeting: async (session, withMic, options = {}) => {
    // Предыдущую встречу закрываем (с выходом из комнаты), пользователь уже перешёл в новую.
    if (connection) {
      try { connection.leave(); } catch { /* уже закрыт */ }
      connection = null;
    }
    detachWakeListeners();
    resetAudioRoute();
    speakerWanted = false;
    micWanted = withMic;

    const map = new Map<string, MeetingParticipant>();
    for (const p of session.participants) map.set(p.id, p);
    map.set(session.participant.id, session.participant);
    const initialMessages = Array.isArray(session.messages) ? session.messages : [];
    const token = session.meeting.token;

    set({
      ...INITIAL,
      token,
      session,
      participants: Array.from(map.values()),
      messages: initialMessages,
      micOn: false,
      micBusy: withMic,
      status: { text: 'Подключаемся…', tone: 'warn' },
      minimized: Boolean(options.minimized),
      startedAt: Date.now(),
    });

    const conn = new MeetingConnection({
      token,
      self: session.participant,
      participants: session.participants,
      iceServers: session.iceServers,
      ws: session.ws,
      callbacks: {
        onParticipants: (participants) => {
          if (get().session?.meeting.token === token) set({ participants });
        },
        onAudio: (participantId, stream) => {
          if (get().session?.meeting.token === token) set((s) => ({ audio: mapStream(s.audio, participantId, stream) }));
        },
        onVideo: (participantId, stream) => {
          if (get().session?.meeting.token === token) set((s) => ({ video: mapStream(s.video, participantId, stream) }));
        },
        onScreen: (participantId, on) => {
          if (get().session?.meeting.token !== token) return;
          set((s) => ({
            participants: s.participants.map((p) => (p.id === participantId ? { ...p, screenOn: on } : p)),
          }));
        },
        onStatus: (text, tone = 'ok') => {
          if (get().session?.meeting.token === token) set({ status: { text, tone } });
        },
        onMic: (on) => {
          if (get().session?.meeting.token !== token) return;
          set({ micOn: on, ...(on ? { micIssue: '' } : {}) });
        },
        onMicError: (micIssue) => {
          if (get().session?.meeting.token === token) set({ micIssue });
        },
        onScreenSelf: (stream, on) => {
          if (get().session?.meeting.token === token) set({ screenStream: stream, screenOn: on });
        },
        onEnded: (reason) => {
          if (get().session?.meeting.token !== token) return;
          showToast(reason, 'info');
          get().leaveMeeting();
        },
        onMessage: (message) => {
          if (get().session?.meeting.token !== token) return;
          set((s) => {
            const merged = mergeMessages(s.messages, [message]);
            return {
              messages: merged.messages,
              chatUnread: s.chatOpen ? 0 : s.chatUnread + merged.added,
            };
          });
        },
        onHistory: (messages) => {
          if (get().session?.meeting.token !== token) return;
          set((s) => {
            const merged = mergeMessages(s.messages, messages);
            return {
              messages: merged.messages,
              chatUnread: s.chatOpen ? 0 : s.chatUnread + merged.added,
            };
          });
        },
        onCursor: (cursor) => {
          if (get().session?.meeting.token !== token) return;
          set((s) => ({
            cursors: {
              ...s.cursors,
              [cursor.participantId]: { ...cursor, at: Date.now() },
            },
          }));
        },
      },
    });
    connection = conn;
    attachWakeListeners();
    void refreshAudioOutputs();
    void conn.start(withMic).finally(() => {
      if (connection === conn && get().session?.meeting.token === token) set({ micBusy: false });
    });
  },

  leaveMeeting: () => {
    const st = get();
    if (!st.session && !connection) return;
    detachWakeListeners();
    const conn = connection;
    connection = null;
    micWanted = false;
    speakerWanted = false;
    try { conn?.leave(); } catch { /* уже закрыт */ }
    resetAudioRoute();
    set({ ...INITIAL });
  },

  toggleMinimized: (value) => set({ minimized: value ?? !get().minimized }),

  toggleMic: async () => {
    const st = get();
    const conn = connection;
    if (!conn || !st.session || st.micBusy) return;
    const next = !st.micOn;
    micWanted = next;
    set({ micBusy: true, micIssue: '' });
    try {
      await conn.setMic(next);
      if (next && !get().micOn) micWanted = false;
    } finally {
      if (connection === conn) set({ micBusy: false });
    }
  },

  toggleScreen: async () => {
    const st = get();
    const conn = connection;
    if (!conn || !st.session || st.screenBusy) return;
    set({ screenBusy: true });
    try {
      if (st.screenOn) await conn.stopScreen();
      else if (!await conn.startScreen() && connection === conn) showToast('Показ экрана не начался', 'info');
    } finally {
      if (connection === conn) set({ screenBusy: false });
    }
  },

  toggleSpeaker: async () => {
    const st = get();
    if (!st.session) return;
    const next = !speakerWanted;
    speakerWanted = next;
    set({ speakerOn: next });
    if (!canSelectSink()) {
      if (!next) set({ outputId: null });
      // На Android/старом Safari громкая связь — это воспроизведение потока через <video> в audioHost (MeetingAudioHost).
      return;
    }
    const apply = (info: AudioOutputsInfo) => {
      if (speakerWanted !== next) return;
      const target = routeTargetForSpeaker(next, info);
      set({ outputId: target.outputId });
      void applySinkToAll(target.sinkId, false);
    };
    const info = getAudioOutputsInfo();
    if (info.outputs.length) {
      const before = routeTargetForSpeaker(next, info).sinkId;
      apply(info);
      void refreshAudioOutputs().then((fresh) => {
        if (!fresh.outputs.length || speakerWanted !== next) return;
        const target = routeTargetForSpeaker(next, fresh);
        if (target.sinkId !== before) apply(fresh);
      });
    } else {
      void refreshAudioOutputs().then((fresh) => {
        if (speakerWanted === next) apply(fresh);
      });
    }
  },

  sendMessage: async (text) => {
    const st = get();
    if (!st.session) throw new Error('Встреча не активна');
    const trimmed = text.trim();
    if (!trimmed) throw new Error('Пустое сообщение');
    const res = await meetingApi.message(st.token, st.session.participant.id, st.session.participant.secret, trimmed);
    set((s) => {
      const merged = mergeMessages(s.messages, [res.message]);
      return { messages: merged.messages };
    });
    return res.message;
  },

  setChatOpen: (open) => set({ chatOpen: open, ...(open ? { chatUnread: 0 } : {}) }),

  resumeAfterWake: () => {
    const st = get();
    if (!st.session) return;
    resumeAudioPlayback();
    if (micWanted && connection) {
      void connection.setMic(true).catch(() => undefined);
    }
    if (st.speakerOn && canSelectSink()) {
      const target = routeTargetForSpeaker(true, getAudioOutputsInfo());
      void applySinkToAll(target.sinkId, true);
    } else {
      onGestureEvent();
    }
    primeIOSAudioCompanion();
  },
}));

export function getMeetingConnection(): MeetingConnection | null {
  return connection;
}

/** Передать курсор зрителя на демонстрации экрана всем участникам встречи. */
export function sendMeetingCursor(screenId: string, x: number, y: number): void {
  connection?.sendCursor(screenId, x, y);
}

/** Уровни говорящих для подсветки/ауры вокруг аватарок в комнате. */
export function meetingSpeakerLevels(): Record<string, number> {
  if (!connection) return {};
  try {
    return connection.speakerLevels();
  } catch {
    return {};
  }
}

export function meetingElapsedSeconds(startedAt: number | null): number {
  if (!startedAt) return 0;
  return Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
}

/**
 * Открыть встречу из приложения (из чата, карточки-приглашения или после создания):
 * в Shar OS — отдельным окном (вход без микрофона делает уже само окно),
 * в браузере — вход без микрофона поверх текущего раздела, его можно свернуть
 * в полоску и продолжить переписку. Для гостей по ссылке /call/<токен> остаётся
 * отдельная страница.
 */
export async function openMeetingFromApp(token: string): Promise<void> {
  const st = useMeetingStore.getState();
  if (st.session) {
    if (st.session.meeting.token === token) {
      st.toggleMinimized(false);
      return;
    }
    showToast('Вы уже в другом звонке', 'info');
    return;
  }
  if (st.joining) return;
  useMeetingStore.setState({ joining: true });
  try {
    const info = await meetingApi.info(token);
    if (!info.me) throw new Error('Войдите в Шар, чтобы присоединиться к звонку');
    if (info.maxParticipants && info.participantCount >= info.maxParticipants) throw new Error('В комнате нет мест');
    const desktop = meetingDesktop();
    if (desktop) {
      const res = await desktop.open(token);
      if (!res?.ok && !res?.focused) {
        throw new Error(res?.busy ? 'Вы уже в другом звонке' : 'Не удалось открыть окно звонка');
      }
      return;
    }
    const joined = await meetingApi.join(token, '');
    await useMeetingStore.getState().startMeeting(joined, false);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Не удалось войти в звонок', 'error');
  } finally {
    useMeetingStore.setState({ joining: false });
  }
}
