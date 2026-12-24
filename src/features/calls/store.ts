import { create } from 'zustand';
import { realtime } from '@/shared/realtime/realtime';
import { dicebearUrl } from '@/shared/ui/Avatar';
import { initials } from '@/shared/ui/format';
import { showToast } from '@/shared/ui/Toast';
import { useChatStore } from '@/features/chat/store';
import { callsApi } from './api';
import { remoteVoiceLevel } from './pulse';
import {
  applySinkToAll, canSelectSink, ensureAudioHost, getAudioOutputsInfo, isIOSDevice, primeIOSAudioCompanion,
  refreshAudioOutputs, resetAudioRoute, routeTargetForSpeaker, type AudioOutputsInfo,
} from './audioRoute';
import { absoluteUrl, callDesktop, type DesktopCallAction, type DesktopIslandState } from './desktop';
import { playCallEvent, playConnectChime, startRingtone, stopRingtone } from './ringtone';
import type { CallConnection, CallEvent, CallKind, CallPeer, CallPhase, CallQuality } from './types';

/**
 * Звонки — прямой WebRTC между двумя людьми (P2P, без сервера медиа).
 *
 * Сервер знает только состав комнаты и пересылает сигнализацию (offer/answer/
 * ICE) через сокет; звук и видео идут напрямую. ICE-серверы (STUN/TURN) берём
 * у бэка: TURN-креды короткоживущие, поэтому конфиг запрашиваем перед звонком.
 *
 * Окно звонка живёт вне раздела: свернул — и оно висит полоской поверх любого
 * экрана, пока не завершишь.
 */

interface CallState {
  phase: CallPhase;
  callId: string | null;
  chatId: string | null;
  kind: CallKind;
  peer: CallPeer | null;
  /** Кто звонит мне — для входящего. */
  incomingFrom: CallPeer | null;
  /** Я инициировал звонок (только он пишет итог в чат). */
  initiator: boolean;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  micOn: boolean;
  camOn: boolean;
  /** Разговор идёт в отдельном окне Shar OS (а не карточкой в приложении). */
  desktop: boolean;
  minimized: boolean;
  startedAt: number | null;
  endedAt: number | null;
  connection: CallConnection;
  /** Качество связи: RTT и потери пакетов, обновляется во время разговора. */
  quality: CallQuality;
  error: string | null;
  /** Куда человек перетащил окно звонка (смещение от обычного места). */
  cardOffset: { x: number; y: number };
  /** Выбранный микрофон (deviceId). null — системный по умолчанию. */
  audioInputId: string | null;
  /** Выбранный выход звука (deviceId). null — системный по умолчанию. */
  audioOutputId: string | null;
  /** Громкая связь: на телефоне выводит звук в динамик, а не в ушной динамик. */
  speakerOn: boolean;
}

interface CallActions {
  startCall: (chatId: string, peerId: string, kind: CallKind) => Promise<void>;
  acceptIncoming: () => Promise<void>;
  declineIncoming: (missed?: boolean) => void;
  hangup: () => void;
  toggleMinimized: (value?: boolean) => void;
  setCardOffset: (x: number, y: number) => void;
  toggleMic: () => void;
  toggleCam: () => void;
  setAudioInput: (deviceId: string | null) => Promise<void>;
  setAudioOutput: (deviceId: string | null) => void;
  setSpeakerOn: (on: boolean) => Promise<void>;
  /** Донастроить маршрут звука по текущему speakerOn (жест уже активен). */
  retrySpeakerRoute: () => void;
  /** После блокировки экрана/возврата во вкладку: вернуть звук и переподхватить микрофон, если ОС его отобрала. */
  resumeAfterWake: () => Promise<void>;
  handleEvent: (event: CallEvent) => void;
}

// Устройства запоминаем между звонками: человек один раз выбирает гарнитуру,
// и она остаётся выбранной. localStorage, а не сервер: это настройка конкретного
// компьютера/телефона, на другом устройстве она не нужна.
const MIC_KEY = 'shar.call.mic';
const OUT_KEY = 'shar.call.output';

function storedDevice(key: string): string | null {
  try { return window.localStorage.getItem(key) || null; } catch { return null; }
}

function rememberDevice(key: string, id: string | null) {
  try {
    if (id) window.localStorage.setItem(key, id);
    else window.localStorage.removeItem(key);
  } catch { /* приватный режим — просто не запомним */ }
}

/**
 * Микрофон-«захват звука» (Stereo Mix, виртуальный кабель, монитор) возвращает
 * собеседнику его же голос: человек слышит себя и не слышит другого. Такие
 * устройства не выбираем по умолчанию и помечаем в списке.
 */
const LOOPBACK_RE = /stereo\s*mix|what\s*u\s*hear|loopback|monitor|cable\s*output|voicemeeter|virtual\s*audio|vb-audio|blackhole|soundflower|aggregate/i;
export function isLoopbackLabel(label: string | undefined | null): boolean {
  return LOOPBACK_RE.test(String(label || ''));
}

function audioConstraints(deviceId: string | null): MediaTrackConstraints {
  return {
    // AEC обязателен: без него динамики возвращают голос собеседнику.
    echoCancellation: { ideal: true },
    noiseSuppression: { ideal: true },
    autoGainControl: { ideal: true },
    channelCount: { ideal: 1 },
    sampleRate: { ideal: 48_000 },
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  };
}

/** Звук с выбранного микрофона (или системного). */
async function getAudioStream(deviceId = useCallStore.getState().audioInputId): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(deviceId), video: false });
  } catch (err) {
    // Устройство отключили/забрали — не блокируем звонок, возвращаемся к системному.
    if (deviceId && (err as { name?: string })?.name === 'OverconstrainedError') {
      rememberDevice(MIC_KEY, null);
      useCallStore.setState({ audioInputId: null });
      return navigator.mediaDevices.getUserMedia({ audio: audioConstraints(null), video: false });
    }
    throw err;
  }
}

const IDLE: Omit<CallState, never> = {
  phase: 'idle',
  callId: null,
  chatId: null,
  kind: 'voice',
  peer: null,
  incomingFrom: null,
  initiator: false,
  localStream: null,
  remoteStream: null,
  micOn: true,
  camOn: false,
  desktop: false,
  minimized: false,
  startedAt: null,
  endedAt: null,
  connection: 'new',
  quality: 'unknown',
  error: null,
  cardOffset: { x: 0, y: 0 },
  audioInputId: storedDevice(MIC_KEY),
  audioOutputId: storedDevice(OUT_KEY),
  speakerOn: false,
};

export const useCallStore = create<CallState & CallActions>((set, get) => ({
  ...IDLE,

  startCall: async (chatId, peerId, kind) => {
    const st = get();
    if (st.phase !== 'idle') return;
    const me = useChatStore.getState().me;
    if (!me || String(peerId) === String(me.id)) return;
    const peer = peerOf(chatId, peerId);
    if (!peer) return;

    // На iPhone сразу запоминаем маршрут до первого await: дальше жест
    // пользователя теряется, а setSinkId без него отклоняется.
    const ios = isIOSDevice();
    const initialSpeakerOn = kind === 'video';
    const route = ios ? routeTargetForSpeaker(initialSpeakerOn, getAudioOutputsInfo()) : null;
    if (ios) {
      ensureAudioHost();
      primeIOSAudioCompanion();
      if (route) void applySinkToAll(route.sinkId, true);
    }

    let stream: MediaStream;
    try {
      stream = await getMedia(kind);
    } catch (err) {
      showToast(mediaError(err), 'error');
      return;
    }
    localStream = stream;
    const callId = crypto.randomUUID();
    const desktop = isDesktopCall(kind);
    set({
      ...IDLE,
      phase: 'outgoing',
      callId,
      chatId,
      kind,
      peer,
      initiator: true,
      localStream: stream,
      micOn: true,
      camOn: kind === 'video',
      speakerOn: initialSpeakerOn,
      ...(ios && route ? { audioOutputId: route.outputId } : {}),
      desktop,
      connection: 'new',
    });
    void refreshAudioOutputs().then(() => {
      const cur = get();
      if (cur.phase !== 'idle' && cur.phase !== 'ended') cur.retrySpeakerRoute();
    });
    if (desktop) openNativeCall(peer, kind, 'outgoing');
    left = false;
    startRingtone('outgoing');
    console.info('[calls]', 'start', JSON.stringify({ callId, chatId, kind, desktop }));
    try {
      const res = await callsApi.signal({
        type: 'join', callId, chatId, toUserIds: [String(peerId)], callType: kind, mode: 'ring',
      });
      if (res.callId && res.callId !== get().callId) set({ callId: res.callId });
      console.info('[calls]', 'join', JSON.stringify({ callId: res.callId, participants: res.participantIds || [] }));
      // Соединение предлагаем только после того, как собеседник реально
      // войдёт в комнату (call_join ниже). Список participantIds с сервера
      // может содержать «призрак» от упавшего клиента — раньше из-за него
      // offer уходил на ещё не принятый звонок, и тот мог соединиться сам.
    } catch (err) {
      finish(err instanceof Error ? err.message : 'Не удалось позвонить');
      return;
    }
    ringTimer = window.setTimeout(() => {
      if (get().phase === 'outgoing') {
        showToast('Абонент не отвечает', 'info');
        get().hangup();
      }
    }, RING_TIMEOUT_MS);
  },

  acceptIncoming: async () => {
    const st = get();
    if (st.phase !== 'incoming' || !st.incomingFrom || !st.callId || !st.chatId) return;
    stopRingtone();
    const peer = st.incomingFrom;
    console.info('[calls]', 'accept', JSON.stringify({ callId: st.callId, from: peer.name, kind: st.kind }));
    const ios = isIOSDevice();
    const initialSpeakerOn = st.kind === 'video';
    const route = ios ? routeTargetForSpeaker(initialSpeakerOn, getAudioOutputsInfo()) : null;
    if (ios) {
      ensureAudioHost();
      primeIOSAudioCompanion();
      if (route) void applySinkToAll(route.sinkId, true);
    }
    let stream: MediaStream;
    try {
      stream = await getMedia(st.kind);
    } catch (err) {
      showToast(mediaError(err), 'error');
      sendLeave(st);
      reset();
      return;
    }
    clearTimeout(incomingTimer);
    localStream = stream;
    set({
      phase: 'connecting',
      peer,
      incomingFrom: null,
      initiator: false,
      localStream: stream,
      micOn: true,
      camOn: st.kind === 'video',
      speakerOn: initialSpeakerOn,
      ...(ios && route ? { audioOutputId: route.outputId } : {}),
      connection: 'connecting',
      minimized: false,
    });
    void refreshAudioOutputs().then(() => {
      const cur = get();
      if (cur.phase !== 'idle' && cur.phase !== 'ended') cur.retrySpeakerRoute();
    });
    try {
      // Входим в ту же комнату: после этого звонящий пришлёт offer.
      const res = await callsApi.signal({
        type: 'join', callId: st.callId, chatId: st.chatId, toUserIds: [String(peer.id)], callType: st.kind, mode: 'ring',
      });
      if (res.callId && res.callId !== get().callId) set({ callId: res.callId });
      await ensurePc();
      startConnectTimeout();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Не удалось принять звонок', 'error');
      finish('Не удалось соединиться');
    }
  },

  declineIncoming: (missed = false) => {
    const st = get();
    if (st.phase !== 'incoming' || !st.callId || !st.chatId) return;
    stopRingtone();
    if (missed) playCallEvent('missed');
    sendLeave(st);
    reset();
  },

  hangup: () => {
    const st = get();
    if (st.phase === 'idle') return;
    stopRingtone();
    finish(st.startedAt ? 'Звонок завершён' : st.phase === 'incoming' ? 'Звонок отклонён' : 'Звонок отменён');
  },

  toggleMinimized: (value) => set({ minimized: value ?? !get().minimized }),

  setCardOffset: (x, y) => set({ cardOffset: { x, y } }),

  toggleMic: () => {
    const on = !get().micOn;
    localStream?.getAudioTracks().forEach((t) => { t.enabled = on; });
    set({ micOn: on });
    syncDesktopControls();
  },

  toggleCam: () => {
    const st = get();
    if (!localStream?.getVideoTracks().length) return;
    const on = !st.camOn;
    localStream.getVideoTracks().forEach((t) => { t.enabled = on; });
    set({ camOn: on });
    syncDesktopControls();
  },

  /**
   * Переключение микрофона на живом звонке. Не пересоздаём peer connection:
   * replaceTrack подменяет только звуковую дорожку, видео и ICE остаются.
   */
  setAudioInput: async (deviceId) => {
    const st = get();
    const next = deviceId || null;
    if (next === st.audioInputId) return;
    const previous = st.audioInputId;
    rememberDevice(MIC_KEY, next);
    set({ audioInputId: next });

    // До ответа/оффера pc ещё нет: выбор применится при следующем getMedia.
    if (!pc || !localStream) return;

    try {
      const fresh = await getAudioStream(next);
      const track = fresh.getAudioTracks()[0];
      if (!track) throw new Error('no audio track');
      const senders = pc.getSenders().filter((s) => s.track?.kind === 'audio');
      if (!senders.length) {
        // Дорожку ещё не добавляли (странная гонка) — добавим как локальную.
        pc.addTrack(track, fresh);
      } else {
        await Promise.all(senders.map((s) => s.replaceTrack(track)));
      }
      localStream.getAudioTracks().forEach((old) => { old.stop(); localStream?.removeTrack(old); });
      localStream.addTrack(track);
      track.enabled = st.micOn;
      set({ localStream: new MediaStream(localStream.getTracks()) });
      console.info('[calls]', 'mic-changed', JSON.stringify({
        label: track.label,
        deviceId: track.getSettings().deviceId,
        echoCancellation: track.getSettings().echoCancellation,
      }));
    } catch (err) {
      rememberDevice(MIC_KEY, previous);
      set({ audioInputId: previous });
      console.warn('[calls]', 'mic-change-failed', (err as { name?: string })?.name || String(err));
      showToast('Не удалось переключить микрофон', 'error');
    }
  },

  setAudioOutput: (deviceId) => {
    const next = deviceId || null;
    rememberDevice(OUT_KEY, next);
    set({ audioOutputId: next });
    console.info('[calls]', 'output-changed', JSON.stringify({ deviceId: next }));
    if (next && !canSelectSink()) {
      showToast('Браузер не умеет выбирать устройство звука — используйте громкую связь', 'info');
      return;
    }
    if (canSelectSink()) void applySinkToAll(next || '', true);
  },

  /**
   * Громкая связь.
   *
   * На десктопе и Android — выбор устройства вывода через setSinkId, а если
   * его нет, удалённый поток играет <video> (мобильные браузеры выводят его
   * в динамик). На iPhone системный маршрут звонка по умолчанию — громкая
   * связь, поэтому «обычный» режим — это явный выбор ушного динамика (см.
   * audioRoute.ts). Устройства берём из кэша, чтобы setSinkId вызвался
   * синхронно внутри нажатия: без жеста iOS его отклоняет.
   */
  setSpeakerOn: async (on) => {
    set({ speakerOn: on });
    console.info('[calls]', 'speaker', JSON.stringify({ on }));
    const ios = isIOSDevice();
    if (!on && !ios) {
      rememberDevice(OUT_KEY, null);
      set({ audioOutputId: null });
    }
    if (!canSelectSink()) {
      console.info('[calls]', 'speaker-video-sink');
      return;
    }

    const apply = (info: AudioOutputsInfo) => {
      if (get().speakerOn !== on) return;
      const target = routeTargetForSpeaker(on, info);
      if (on && !ios && !target.outputId) {
        console.info('[calls]', 'speaker-device-missing');
        return;
      }
      if (!ios) {
        if (on) rememberDevice(OUT_KEY, target.outputId);
        else rememberDevice(OUT_KEY, null);
      }
      set({ audioOutputId: target.outputId });
      void applySinkToAll(target.sinkId, false);
      console.info('[calls]', 'speaker-route', JSON.stringify({
        on, ios, sink: target.sinkId ? 'device' : 'default',
        hasSpeaker: Boolean(info.speakerId), hasReceiver: Boolean(info.receiverId),
      }));
    };

    const info = getAudioOutputsInfo();
    if (info.outputs.length) {
      const before = routeTargetForSpeaker(on, info).sinkId;
      apply(info);
      void refreshAudioOutputs().then((fresh) => {
        if (get().speakerOn !== on || !fresh.outputs.length) return;
        const target = routeTargetForSpeaker(on, fresh);
        if (target.sinkId !== before || target.outputId !== get().audioOutputId) apply(fresh);
      });
    } else {
      void refreshAudioOutputs().then((fresh) => apply(fresh));
    }
  },

  retrySpeakerRoute: () => {
    const st = get();
    if (st.phase === 'idle' || st.phase === 'ended') return;
    if (!isIOSDevice() || !canSelectSink()) return;
    const info = getAudioOutputsInfo();
    if (!info.outputs.length) return;
    const target = routeTargetForSpeaker(st.speakerOn, info);
    if (st.audioOutputId !== target.outputId) set({ audioOutputId: target.outputId });
    // applySink пропускает элементы с уже применённым sink; повтор нужен для
    // новых элементов (трек пришёл позже) — и всё это внутри текущего жеста.
    void applySinkToAll(target.sinkId, true);
  },

  resumeAfterWake: async () => {
    const st = get();
    if (st.phase === 'idle' || st.phase === 'ended') return;
    if (!pc || !localStream) return;
    const track = localStream.getAudioTracks()[0];
    if (st.micOn && (!track || track.readyState === 'ended' || track.muted)) {
      try {
        const fresh = await getAudioStream(st.audioInputId);
        const next = fresh.getAudioTracks()[0];
        if (!next) return;
        const senders = pc.getSenders().filter((s) => s.track?.kind === 'audio');
        if (senders.length) await Promise.all(senders.map((s) => s.replaceTrack(next)));
        else pc.addTrack(next, fresh);
        if (track) {
          try { track.stop(); } catch { /* уже остановлен */ }
          localStream.removeTrack(track);
        }
        localStream.addTrack(next);
        next.enabled = st.micOn;
        set({ localStream: new MediaStream(localStream.getTracks()) });
        console.info('[calls]', 'mic-resumed');
      } catch (err) {
        console.warn('[calls]', 'mic-resume-failed', (err as { name?: string })?.name || String(err));
      }
    }
    if (st.speakerOn && canSelectSink()) {
      const target = routeTargetForSpeaker(true, getAudioOutputsInfo());
      void applySinkToAll(target.sinkId, true);
    }
  },

  handleEvent: (event) => {
    if (!event?.type?.startsWith('call_')) return;
    const type = event.type.slice(5);
    const callId = String(event.callId || '');
    if (!callId) return;
    const fromId = String(event.fromUserId || '');
    const meId = String(useChatStore.getState().me?.id || '');
    if (fromId && fromId === meId) {
      // Своё же событие приходит и на другие сессии этого человека. Если одна
      // из них уже ответила (join от себя), остальные не должны продолжать
      // звонить: в Telegram звонок «снимается» на всех устройствах.
      if (type === 'join') dropIncomingElsewhere(callId);
      return;
    }
    const st = get();

    if (type === 'join') {
      // Кто-то открыл комнату в этом чате. В 1:1 это входящий звонок — если мы
      // свободны. Если заняты, вежливо выходим, чтобы звонящий не ждал впустую.
      if (event.isGroup) return;
      if (st.phase === 'idle') {
        const peer = peerOf(String(event.chatId || ''), fromId, event.fromUserName);
        if (!peer) return;
        const kind: CallKind = event.callType === 'video' ? 'video' : 'voice';
        const desktop = isDesktopCall(kind);
        set({
          ...IDLE,
          phase: 'incoming',
          callId,
          chatId: String(event.chatId || ''),
          kind,
          peer,
          incomingFrom: peer,
          initiator: false,
          desktop,
        });
        if (desktop) openNativeCall(peer, kind, 'incoming');
        left = false;
        startRingtone('incoming');
        console.info('[calls]', 'incoming', JSON.stringify({ callId, from: peer.name, kind, desktop }));
        incomingTimer = window.setTimeout(() => {
          if (get().phase === 'incoming' && get().callId === callId) get().declineIncoming(true);
        }, INCOMING_TIMEOUT_MS);
        return;
      }
      if (st.phase === 'outgoing' && st.callId === callId && fromId === String(st.peer?.id)) {
        // Собеседник принял звонок и вошёл в комнату — предлагаем соединение.
        clearTimeout(ringTimer);
        stopRingtone();
        set({ phase: 'connecting' });
        void beginOffer();
        return;
      }
      if (st.callId !== callId) {
        // Заняты другим звонком: сообщаем, что не можем принять.
        void callsApi.signal({
          type: 'leave', callId, chatId: String(event.chatId || ''), toUserIds: [], callType: event.callType,
        }).catch(() => undefined);
      }
      return;
    }

    if (st.callId !== callId || !st.peer) return;
    const fromPeer = fromId === String(st.peer.id);
    if (!fromPeer) return;

    if (type === 'offer') {
      // Пока человек не принял звонок, offer — это либо «призрак» старой
      // комнаты, либо гонка; принимать его нельзя. После ответа фаза уже
      // connecting, и предложение придёт повторно на наш call_join.
      if (st.phase !== 'connecting' && st.phase !== 'active') return;
      void acceptOffer(event.payload?.sdp as RTCSessionDescriptionInit | undefined);
      return;
    }
    if (type === 'answer') {
      stopRingtone();
      const sdp = event.payload?.sdp as RTCSessionDescriptionInit | undefined;
      if (sdp && pc) void pc.setRemoteDescription(sdp).then(flushIce).catch(() => undefined);
      return;
    }
    if (type === 'ice-candidate') {
      const candidate = event.payload?.candidate as RTCIceCandidateInit | undefined;
      if (candidate) void addIce(candidate);
      return;
    }
    if (type === 'leave') {
      if (st.phase === 'incoming') {
        playCallEvent('missed');
        reset();
      } else {
        finish(st.startedAt ? 'Собеседник завершил звонок' : 'Звонок отменён');
      }
      return;
    }
    if (type === 'participant_left' && st.phase === 'active') {
      finish('Собеседник вышел из звонка');
    }
  },
}));

// Страховка поверх явных вызовов stopRingtone: соединение/разговор и завершение
// никогда не должны оставлять звук звонка. Если новый код забудет остановить
// рингтон в своей ветке, переход фазы сделает это за него.
useCallStore.subscribe((state) => {
  if (state.phase !== 'incoming' && state.phase !== 'outgoing') stopRingtone();
});

/** Звонок приняли на другом устройстве/вкладке — здесь только гасим вызов. */
function dropIncomingElsewhere(callId: string) {
  const st = useCallStore.getState();
  if (st.phase !== 'incoming' || st.callId !== callId) return;
  console.info('[calls]', 'answered-elsewhere', JSON.stringify({ callId }));
  stopRingtone();
  window.clearTimeout(incomingTimer);
  incomingTimer = 0;
  const wasDesktop = st.desktop;
  useCallStore.setState({ ...IDLE, cardOffset: st.cardOffset });
  if (wasDesktop) closeNativeCall();
  showToast('Звонок принят на другом устройстве', 'info');
}

// ── Внутреннее: WebRTC, ICE, таймеры ────────────────────────────────────────

const RING_TIMEOUT_MS = 35_000;
const CONNECT_TIMEOUT_MS = 25_000;
const INCOMING_TIMEOUT_MS = 45_000;
const ENDED_MS = 2400;

let pc: RTCPeerConnection | null = null;
let localStream: MediaStream | null = null;
let pendingIce: RTCIceCandidateInit[] = [];
let ringTimer = 0;
let connectTimer = 0;
let incomingTimer = 0;
let endedTimer = 0;
let statsTimer = 0;
let voiceTimer = 0;
let iceRestartTimer = 0;
let iceRestartAttempts = 0;
let logged = false;
// Уже отправили 'leave' за этот звонок: второй раз комнату не трогаем.
let left = false;
let unsubscribe: (() => void) | null = null;
let desktopOff: Array<() => void> = [];
let iceCache: { at: number; servers: RTCIceServer[] } | null = null;

/**
 * Отдельное окно звонка умеет только звук: видео (удалённое и своё) живёт в
 * карточке приложения, поэтому видеозвонки туда не отправляем.
 */
function isDesktopCall(kind: CallKind): boolean {
  return kind === 'voice' && !!callDesktop();
}

function openNativeCall(peer: CallPeer, kind: CallKind, direction: 'incoming' | 'outgoing') {
  const desk = callDesktop();
  if (!desk) return;
  void (async () => {
    // call.html живёт на file:// и не загружает http-аватар напрямую, поэтому
    // передаём картинку data-URL — иначе человек видел бы пустой кружок.
    const callerAvatar = await avatarDataUrl(peer.avatar, peer.name || peer.id);
    await desk.open({
      callerName: peer.name,
      callerInitials: initials(peer.name),
      callerAvatar,
      callType: kind === 'video' ? 'video' : 'audio',
      direction,
    });
  })().catch(() => undefined);
}

async function avatarDataUrl(url: string | undefined, seed: string): Promise<string> {
  // Нет фото — тот же сгенерированный портрет, что и в списке чатов.
  const fallback = dicebearUrl(seed, 160);
  const absolute = absoluteUrl(url);
  if (!absolute || absolute.startsWith('data:')) return absolute || fallback;
  try {
    const res = await fetch(absolute, { credentials: 'same-origin' });
    if (!res.ok) return fallback;
    const blob = await res.blob();
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  } catch {
    return fallback;
  }
}

/** Гасит отдельное окно; само окно живёт до действия человека. */
function closeNativeCall() {
  callDesktop()?.updateState('idle');
}

/** Выходим из комнаты один раз за звонок — в том числе когда её покинул собеседник. */
function sendLeave(st: CallState) {
  if (left || !st.callId || !st.chatId) return;
  left = true;
  console.info('[calls]', 'leave', JSON.stringify({ callId: st.callId, phase: st.phase }));
  void callsApi.signal({
    type: 'leave', callId: st.callId, chatId: st.chatId, toUserIds: [], callType: st.kind,
  }).catch(() => undefined);
}

/** Микрофон/камеру могли переключить в островке — окно должно знать. */
function syncDesktopControls(state = useCallStore.getState()) {
  if (!state.desktop) return;
  callDesktop()?.syncControls?.({
    muted: !state.micOn, cameraOff: !state.camOn,
    reconnecting: state.connection !== 'connected', poor: state.quality === 'poor',
  });
}

function applyDesktopAction(action: DesktopCallAction | null | undefined) {
  const type = action?.type;
  if (!type) return;
  console.info('[calls]', 'desktop-action', JSON.stringify(action));
  const st = useCallStore.getState();
  if (type === 'answer') {
    void st.acceptIncoming();
    return;
  }
  if (type === 'reject' || type === 'cancel') {
    if (st.phase === 'incoming') st.declineIncoming(type === 'cancel');
    else st.hangup();
    return;
  }
  if (type === 'hangup' || type === 'closed') {
    // Окно закрыли посреди разговора — это и есть завершение звонка.
    if (st.phase === 'incoming') st.declineIncoming(true);
    else if (['outgoing', 'connecting', 'active'].includes(st.phase)) st.hangup();
    return;
  }
  if (type === 'mute') {
    // call.html присылает value = «микрофон выключен».
    if (st.micOn === Boolean(action.value)) st.toggleMic();
    return;
  }
  if (type === 'video') {
    if (st.camOn !== Boolean(action.value)) st.toggleCam();
  }
}

function applyIslandState(data: DesktopIslandState | null | undefined) {
  const st = useCallStore.getState();
  if (!st.desktop) return;
  useCallStore.setState({ minimized: Boolean(data?.state) });
}

function reset() {
  stopRingtone();
  resetAudioRoute();
  const current = useCallStore.getState();
  // Выгрузили страницу/приложение посреди звонка — хотя бы выходим из комнаты.
  if (!left && current.phase !== 'idle' && current.phase !== 'ended') sendLeave(current);
  left = false;
  clearCallTimers();
  if (pc) { try { pc.close(); } catch { /* уже закрыт */ } pc = null; }
  localStream?.getTracks().forEach((t) => t.stop());
  localStream = null;
  pendingIce = [];
  logged = false;
  const wasDesktop = useCallStore.getState().desktop;
  useCallStore.setState({ ...IDLE, cardOffset: useCallStore.getState().cardOffset });
  if (wasDesktop) closeNativeCall();
}

function clearCallTimers() {
  window.clearTimeout(ringTimer); ringTimer = 0;
  window.clearTimeout(incomingTimer); incomingTimer = 0;
  window.clearTimeout(connectTimer); connectTimer = 0;
  window.clearTimeout(endedTimer); endedTimer = 0;
  window.clearTimeout(iceRestartTimer); iceRestartTimer = 0;
  iceRestartAttempts = 0;
  stopQualityStats();
}

function finish(reason: string) {
  const st = useCallStore.getState();
  if (st.phase === 'idle') return;
  stopRingtone();
  playCallEvent(st.phase === 'incoming' && !st.startedAt ? 'missed' : 'end');
  if (!left) sendLeave(st);
  console.info('[calls]', 'finish', JSON.stringify({
    reason,
    callId: st.callId,
    duration: st.startedAt ? Math.max(1, Math.round((Date.now() - st.startedAt) / 1000)) : 0,
  }));
  clearCallTimers();
  if (pc) { try { pc.close(); } catch { /* уже закрыт */ } pc = null; }
  pendingIce = [];
  // Итог звонка в чат пишет только инициатор и только если действительно говорили.
  if (st.initiator && st.startedAt && !logged && st.callId && st.chatId) {
    logged = true;
    const me = useChatStore.getState().me;
    if (me) {
      void callsApi.log({
        callId: st.callId,
        chatId: st.chatId,
        authorId: String(me.id),
        callType: st.kind,
        duration: Math.max(1, Math.round((Date.now() - st.startedAt) / 1000)),
        remoteUserId: st.peer?.id,
      }).catch(() => undefined);
    }
  }
  localStream?.getTracks().forEach((t) => t.stop());
  localStream = null;
  resetAudioRoute();
  useCallStore.setState({
    phase: 'ended',
    endedAt: Date.now(),
    error: reason,
    localStream: null,
    remoteStream: null,
    minimized: false,
    incomingFrom: null,
  });
  if (st.desktop) closeNativeCall();
  endedTimer = window.setTimeout(() => {
    if (useCallStore.getState().phase === 'ended') reset();
  }, ENDED_MS);
}

function startConnectTimeout() {
  window.clearTimeout(connectTimer);
  connectTimer = window.setTimeout(() => {
    if (['connecting', 'outgoing'].includes(useCallStore.getState().phase)) {
      showToast('Не удалось установить соединение', 'error');
      useCallStore.getState().hangup();
    }
  }, CONNECT_TIMEOUT_MS);
}

async function ensureIce(): Promise<RTCIceServer[]> {
  if (iceCache && Date.now() - iceCache.at < 10 * 60_000) return iceCache.servers;
  try {
    const cfg = await callsApi.ice();
    iceCache = { at: Date.now(), servers: cfg.iceServers || [] };
    return iceCache.servers;
  } catch {
    return iceCache?.servers || [];
  }
}

type StatFields = Record<string, unknown>;

function stopQualityStats() {
  if (statsTimer) window.clearInterval(statsTimer);
  if (voiceTimer) window.clearInterval(voiceTimer);
  statsTimer = 0;
  voiceTimer = 0;
}

/**
 * Раз в 3 секунды смотрим RTT и потери пакетов. Три состояния хватает, чтобы
 * показать «плохо/норм/хорошо» без технического шума, как в Telegram.
 */
function startQualityStats(connection: RTCPeerConnection) {
  stopQualityStats();
  const tick = async () => {
    if (pc !== connection || connection.connectionState !== 'connected') return;
    try {
      const report = await connection.getStats();
      let rttMs = 0;
      let loss = 0;
      let received = 0;
      let lost = 0;
      report.forEach((stat) => {
        const s = stat as unknown as StatFields;
        if (s.type === 'candidate-pair' && s.state === 'succeeded' && typeof s.currentRoundTripTime === 'number') {
          rttMs = Math.max(rttMs, s.currentRoundTripTime * 1000);
        }
        if (s.type === 'remote-inbound-rtp' && s.kind === 'audio') {
          if (typeof s.roundTripTime === 'number') rttMs = Math.max(rttMs, s.roundTripTime * 1000);
          if (typeof s.fractionLost === 'number') loss = Math.max(loss, s.fractionLost);
        }
        if (s.type === 'inbound-rtp' && s.kind === 'audio') {
          if (typeof s.packetsReceived === 'number') received = Math.max(received, s.packetsReceived);
          if (typeof s.packetsLost === 'number') lost = Math.max(lost, s.packetsLost);
        }
      });
      const lossPct = received + lost > 0 ? (lost / (received + lost)) * 100 : loss * 100;
      const quality: CallQuality = (rttMs > 350 || lossPct > 8) ? 'poor'
        : (rttMs > 180 || lossPct > 2) ? 'ok'
          : 'good';
      useCallStore.setState({ quality });
    } catch { /* getStats sometimes fails right after a reconnect */ }
  };
  void tick();
  statsTimer = window.setInterval(() => void tick(), 3000);
  const desk = useCallStore.getState().desktop && callDesktop();
  if (desk) {
    // В тишине и при свёрнутом окне не гоняем сообщения через IPC.
    let last = 0;
    voiceTimer = window.setInterval(() => {
      const st = useCallStore.getState();
      const level = st.phase === 'active' && !st.minimized && pc === connection
        ? Math.round(remoteVoiceLevel(connection) * 100) / 100 : 0;
      if (level !== last) desk.syncControls?.({ voiceLevel: level });
      last = level;
    }, 60);
  }
}

function clearIceRestart() {
  if (iceRestartTimer) window.clearTimeout(iceRestartTimer);
  iceRestartTimer = 0;
  iceRestartAttempts = 0;
}

function scheduleIceRestart(reason: string) {
  if (iceRestartTimer) return;
  if (iceRestartAttempts >= 2) return;
  const st = useCallStore.getState();
  if (st.phase !== 'active' && st.phase !== 'connecting') return;
  useCallStore.setState({ connection: 'disconnected' });
  iceRestartTimer = window.setTimeout(() => {
    iceRestartTimer = 0;
    void restartIce(reason);
  }, 2500);
}

/**
 * Пересобираем ICE, не сбрасывая звонок: новый offer с iceRestart, собеседник
 * отвечает как на обычный. Двух попыток хватает; после них честно завершаем.
 */
async function restartIce(reason: string) {
  const connection = pc;
  const st = useCallStore.getState();
  if (!connection || (st.phase !== 'active' && st.phase !== 'connecting')) return;
  if (connection.connectionState === 'connected') return;
  if (iceRestartAttempts >= 2) {
    showToast('Связь не восстанавливается', 'error');
    useCallStore.getState().hangup();
    return;
  }
  iceRestartAttempts += 1;
  console.info('[calls]', 'ice-restart', JSON.stringify({ reason, attempt: iceRestartAttempts }));
  useCallStore.setState({ connection: 'disconnected' });
  try {
    const offer = await connection.createOffer({ iceRestart: true });
    await connection.setLocalDescription(offer);
    await sendSignal('offer', { sdp: connection.localDescription?.toJSON() });
    startConnectTimeout();
    window.setTimeout(() => {
      if (pc !== connection) return;
      if (connection.connectionState !== 'connected') scheduleIceRestart('retry');
    }, 8000);
  } catch (err) {
    console.warn('[calls]', 'ice-restart-failed', (err as { name?: string })?.name || String(err));
    if (iceRestartAttempts >= 2) {
      showToast('Связь не восстанавливается', 'error');
      useCallStore.getState().hangup();
    } else {
      scheduleIceRestart('retry');
    }
  }
}

function handleNetworkOnline() {
  const st = useCallStore.getState();
  if (st.phase === 'active' || st.phase === 'connecting') scheduleIceRestart('network-online');
}

async function ensurePc(): Promise<RTCPeerConnection> {
  if (pc) return pc;
  const servers = await ensureIce();
  pc = new RTCPeerConnection({ iceServers: servers, iceCandidatePoolSize: 4 });
  localStream?.getTracks().forEach((track) => { try { pc!.addTrack(track, localStream!); } catch { /* уже добавлен */ } });
  pc.onicecandidate = (e) => {
    if (e.candidate) void sendSignal('ice-candidate', { candidate: e.candidate.toJSON() });
  };
  pc.ontrack = (e) => {
    const stream = e.streams[0] || new MediaStream([e.track]);
    // Защита от самопрослушивания: если браузер вернул нам нашу же дорожку
    // (бывает при кривом SDP/эхе сигналинга), не выводим её в динамик.
    if (localStream?.getTracks().some((t) => t.id === e.track.id)) {
      console.warn('[calls]', 'remote-track-is-local', JSON.stringify({ trackId: e.track.id }));
      showToast('Звук собеседника не подключён — браузер вернул ваш микрофон', 'error');
      return;
    }
    // Пришёл звук собеседника — соединение состоялось, гудки больше не нужны.
    stopRingtone();
    console.info('[calls]', 'remote-track', JSON.stringify({
      kind: e.track.kind,
      streams: e.streams.length,
      trackId: e.track.id,
      streamId: stream.id,
    }));
    useCallStore.setState({ remoteStream: stream });
  };
  pc.onconnectionstatechange = () => {
    const p = pc;
    if (!p) return;
    const state = p.connectionState as CallConnection;
    console.info('[calls]', 'connection', state);
    useCallStore.setState({ connection: state });
    if (state === 'connected') {
      clearIceRestart();
      window.clearTimeout(connectTimer);
      stopQualityStats();
      startQualityStats(p);
      stopRingtone();
      const st = useCallStore.getState();
      if (st.phase !== 'active') playConnectChime();
      useCallStore.setState({ phase: 'active', startedAt: st.startedAt || Date.now() });
      if (st.desktop) callDesktop()?.updateState('connected');
    } else if (state === 'disconnected') {
      scheduleIceRestart('disconnected');
    } else if (state === 'failed') {
      scheduleIceRestart('failed');
    }
  };
  pc.oniceconnectionstatechange = () => {
    const p = pc;
    if (!p) return;
    if (p.iceConnectionState === 'failed') scheduleIceRestart('ice-failed');
    if ((p.iceConnectionState === 'connected' || p.iceConnectionState === 'completed') && p.connectionState === 'connected') {
      clearIceRestart();
    }
  };
  return pc;
}

async function beginOffer() {
  const st = useCallStore.getState();
  if (st.phase !== 'connecting' || !st.peer) return;
  try {
    const p = await ensurePc();
    const offer = await p.createOffer();
    await p.setLocalDescription(offer);
    await sendSignal('offer', { sdp: p.localDescription?.toJSON() });
    startConnectTimeout();
  } catch {
    showToast('Не удалось установить соединение', 'error');
    useCallStore.getState().hangup();
  }
}

async function acceptOffer(sdp?: RTCSessionDescriptionInit) {
  if (!sdp) return;
  const st = useCallStore.getState();
  if (!st.peer) return;
  try {
    const p = await ensurePc();
    await p.setRemoteDescription(sdp);
    await flushIce();
    const answer = await p.createAnswer();
    await p.setLocalDescription(answer);
    await sendSignal('answer', { sdp: p.localDescription?.toJSON() });
  } catch {
    showToast('Не удалось установить соединение', 'error');
    useCallStore.getState().hangup();
  }
}

async function addIce(candidate: RTCIceCandidateInit) {
  if (!pc || !pc.remoteDescription) { pendingIce.push(candidate); return; }
  try { await pc.addIceCandidate(candidate); } catch { /* устаревший кандидат — не страшно */ }
}

async function flushIce() {
  if (!pc) return;
  const queued = pendingIce;
  pendingIce = [];
  for (const c of queued) {
    try { await pc.addIceCandidate(c); } catch { /* ignore */ }
  }
}

async function sendSignal(type: 'offer' | 'answer' | 'ice-candidate', payload: Record<string, unknown>) {
  const st = useCallStore.getState();
  if (!st.callId || !st.chatId || !st.peer) return;
  await callsApi.signal({
    type,
    callId: st.callId,
    chatId: st.chatId,
    toUserIds: [String(st.peer.id)],
    callType: st.kind,
    payload,
  });
}

async function getMedia(kind: CallKind): Promise<MediaStream> {
  const preferred = useCallStore.getState().audioInputId;
  const video: MediaTrackConstraints | false = kind === 'video'
    ? { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' }
    : false;

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(preferred), video });
  } catch (err) {
    // Выбранную гарнитуру отключили — не оставляем человека без звонка.
    if (preferred && (err as { name?: string })?.name === 'OverconstrainedError') {
      rememberDevice(MIC_KEY, null);
      useCallStore.setState({ audioInputId: null });
      stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(null), video });
    } else {
      throw err;
    }
  }

  // Системный микрофон может оказаться Stereo Mix / виртуальным кабелем:
  // собеседник услышит сам себя. Если человек не выбрал устройство явно,
  // молча переходим на первый настоящий микрофон.
  if (!preferred) {
    const first = stream.getAudioTracks()[0];
    if (first && isLoopbackLabel(first.label)) {
      try {
        const all = await navigator.mediaDevices.enumerateDevices();
        const real = all.find((d) => d.kind === 'audioinput'
          && d.deviceId !== 'default' && d.deviceId !== 'communications'
          && !isLoopbackLabel(d.label));
        if (real) {
          const better = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(real.deviceId), video });
          stream.getTracks().forEach((t) => t.stop());
          stream = better;
          console.info('[calls]', 'mic-auto', JSON.stringify({ label: real.label, deviceId: real.deviceId }));
          showToast('Системный микрофон захватывал звук — включён настоящий. Проверьте «Звук» в звонке.', 'info');
        } else {
          showToast('Микрофон захватывает звук системы — выберите настоящий в «Звук»', 'info');
        }
      } catch { /* не мешаем звонку из-за списка устройств */ }
    }
  }

  const track = stream.getAudioTracks()[0];
  if (track) {
    const s = track.getSettings();
    console.info('[calls]', 'media', JSON.stringify({
      label: track.label,
      deviceId: s.deviceId,
      echoCancellation: s.echoCancellation,
      noiseSuppression: s.noiseSuppression,
      autoGainControl: s.autoGainControl,
    }));
  }
  // После разрешения на микрофон у устройств появляются человеческие названия —
  // запоминаем, где «Динамик», а где «Ушной динамик».
  void refreshAudioOutputs();
  return stream;
}

function mediaError(err: unknown): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Нет доступа к микрофону и камере';
  if (name === 'NotFoundError') return 'Не найдены микрофон или камера';
  if (name === 'NotReadableError') return 'Микрофон или камера заняты другим приложением';
  return 'Не удалось включить микрофон и камеру';
}

/** Кто собеседник: имя и аватар из уже загруженных людей чата. */
function peerOf(chatId: string, peerId: string, fallbackName?: string): CallPeer | null {
  const { users, chats } = useChatStore.getState();
  const user = users[String(peerId)];
  const chat = chats[String(chatId)];
  const name = fallbackName?.trim() || user?.name?.trim() || chat?.title?.trim() || 'Собеседник';
  return { id: String(peerId), name, avatar: user?.avatar };
}

let incomingPollTimer = 0;
let incomingPollBusy = false;
const INCOMING_POLL_MS = 5000;

/**
 * Опрос /api/calls/incoming — страховка на случай, когда WS-событие call_join
 * не дошло (сокет переподключался, вкладка/приложение только что открылись по
 * пущу). Возвращает звонок в состояние incoming тем же путём, что и сокет.
 */
async function pollIncomingRing(): Promise<void> {
  if (incomingPollBusy) return;
  if (useCallStore.getState().phase !== 'idle') return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  incomingPollBusy = true;
  try {
    const ring = await callsApi.incoming();
    if (!ring?.ringing || !ring.callId || !ring.chatId || !ring.fromUserId) return;
    if (useCallStore.getState().phase !== 'idle') return;
    useCallStore.getState().handleEvent({
      type: 'call_join',
      callId: ring.callId,
      chatId: ring.chatId,
      fromUserId: ring.fromUserId,
      fromUserName: ring.fromUserName,
      callType: ring.callType || 'voice',
      isGroup: Boolean(ring.isGroup),
    });
  } catch { /* сети нет — следующий тик повторит */ } finally {
    incomingPollBusy = false;
  }
}

function onCallWake() {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  void pollIncomingRing();
}

function onAudioDeviceChange() {
  void refreshAudioOutputs().then(() => {
    const st = useCallStore.getState();
    if (st.phase !== 'idle' && st.phase !== 'ended') st.retrySpeakerRoute();
  });
}

/** Подписка на сигнализацию. Вызывается один раз при входе в приложение. */
export function startCallEvents() {
  if (unsubscribe) return;
  unsubscribe = realtime.subscribe((event) => {
    if (String((event as { type?: string }).type || '') === 'resync') void pollIncomingRing();
    useCallStore.getState().handleEvent(event as CallEvent);
  });
  window.addEventListener('online', handleNetworkOnline);
  window.addEventListener('online', onCallWake);
  window.addEventListener('focus', onCallWake);
  document.addEventListener('visibilitychange', onCallWake);
  void refreshAudioOutputs();
  navigator.mediaDevices?.addEventListener?.('devicechange', onAudioDeviceChange);
  incomingPollTimer = window.setInterval(() => {
    if (useCallStore.getState().phase === 'idle') void pollIncomingRing();
  }, INCOMING_POLL_MS);
  void pollIncomingRing();
  const desk = callDesktop();
  if (!desk) return;
  // Действия из отдельного окна звонка (ответ, сброс, микрофон) и его островок.
  const offAction = desk.onAction(applyDesktopAction);
  const offIsland = desk.onIslandUpdate(applyIslandState);
  desktopOff.push(useCallStore.subscribe((next, prev) => {
    if (next.desktop && next.phase === 'active' && (next.phase !== prev.phase || next.connection !== prev.connection || next.quality !== prev.quality)) {
      syncDesktopControls(next);
    }
  }));
  if (typeof offAction === 'function') desktopOff.push(offAction);
  if (typeof offIsland === 'function') desktopOff.push(offIsland);
}

export function stopCallEvents() {
  unsubscribe?.();
  unsubscribe = null;
  window.removeEventListener('online', handleNetworkOnline);
  window.removeEventListener('online', onCallWake);
  window.removeEventListener('focus', onCallWake);
  document.removeEventListener('visibilitychange', onCallWake);
  navigator.mediaDevices?.removeEventListener?.('devicechange', onAudioDeviceChange);
  window.clearInterval(incomingPollTimer);
  incomingPollTimer = 0;
  incomingPollBusy = false;
  desktopOff.forEach((off) => { try { off(); } catch { /* уже отписан */ } });
  desktopOff = [];
  reset();
}

/** Сколько идёт звонок — для таймера в окне. */
export function callDuration(state: CallState): number {
  if (!state.startedAt) return 0;
  return Math.max(0, Math.floor(((state.endedAt || Date.now()) - state.startedAt) / 1000));
}
