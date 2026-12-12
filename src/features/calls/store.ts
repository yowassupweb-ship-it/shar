import { create } from 'zustand';
import { realtime } from '@/shared/realtime/realtime';
import { dicebearUrl } from '@/shared/ui/Avatar';
import { initials } from '@/shared/ui/format';
import { showToast } from '@/shared/ui/Toast';
import { useChatStore } from '@/features/chat/store';
import { callsApi } from './api';
import { absoluteUrl, callDesktop, type DesktopCallAction, type DesktopIslandState } from './desktop';
import { playCallEvent, playConnectChime, startRingtone, stopRingtone } from './ringtone';
import type { CallConnection, CallEvent, CallKind, CallPeer, CallPhase } from './types';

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
  error: string | null;
  /** Куда человек перетащил окно звонка (смещение от обычного места). */
  cardOffset: { x: number; y: number };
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
  handleEvent: (event: CallEvent) => void;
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
  error: null,
  cardOffset: { x: 0, y: 0 },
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
      desktop,
      connection: 'new',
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
      connection: 'connecting',
      minimized: false,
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
  callDesktop()?.syncControls?.({ muted: !state.micOn, cameraOff: !state.camOn });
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
    // Пришёл звук собеседника — соединение состоялось, гудки больше не нужны.
    stopRingtone();
    console.info('[calls]', 'remote-track', JSON.stringify({ kind: e.track.kind, streams: e.streams.length }));
    useCallStore.setState({ remoteStream: stream });
  };
  pc.onconnectionstatechange = () => {
    const p = pc;
    if (!p) return;
    const state = p.connectionState as CallConnection;
    console.info('[calls]', 'connection', state);
    useCallStore.setState({ connection: state });
    if (state === 'connected') {
      window.clearTimeout(connectTimer);
      // Сначала тишина, потом короткий «дзынь» соединения: обрывок рингтона
      // в начале разговора недопустим.
      stopRingtone();
      const st = useCallStore.getState();
      if (st.phase !== 'active') playConnectChime();
      useCallStore.setState({ phase: 'active', startedAt: st.startedAt || Date.now() });
      if (st.desktop) callDesktop()?.updateState('connected');
    } else if (state === 'failed') {
      showToast('Связь потеряна', 'error');
      useCallStore.getState().hangup();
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
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: kind === 'video' ? { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' } : false,
  });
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

/** Подписка на сигнализацию. Вызывается один раз при входе в приложение. */
export function startCallEvents() {
  if (unsubscribe) return;
  unsubscribe = realtime.subscribe((event) => {
    useCallStore.getState().handleEvent(event as CallEvent);
  });
  const desk = callDesktop();
  if (!desk) return;
  // Действия из отдельного окна звонка (ответ, сброс, микрофон) и его островок.
  const offAction = desk.onAction(applyDesktopAction);
  const offIsland = desk.onIslandUpdate(applyIslandState);
  if (typeof offAction === 'function') desktopOff.push(offAction);
  if (typeof offIsland === 'function') desktopOff.push(offIsland);
}

export function stopCallEvents() {
  unsubscribe?.();
  unsubscribe = null;
  desktopOff.forEach((off) => { try { off(); } catch { /* уже отписан */ } });
  desktopOff = [];
  reset();
}

/** Сколько идёт звонок — для таймера в окне. */
export function callDuration(state: CallState): number {
  if (!state.startedAt) return 0;
  return Math.max(0, Math.floor(((state.endedAt || Date.now()) - state.startedAt) / 1000));
}
