import { meetingApi, type MeetingChatMessage, type MeetingParticipant } from './meetingApi';

/**
 * Mesh-комната встречи: один RTCPeerConnection на каждого участника.
 *
 * Сигнализация — HTTP (offer/answer/ICE), приём событий — WebSocket комнаты.
 * Видео-трансивер создаётся заранее, поэтому демонстрация экрана включается
 * replaceTrack без повторной переговорки и без «мигания» соединения.
 */

export type MeetingStatusTone = 'ok' | 'warn' | 'error';

export interface MeetingCallbacks {
  onParticipants: (participants: MeetingParticipant[]) => void;
  onAudio: (participantId: string, stream: MediaStream | null) => void;
  onVideo: (participantId: string, stream: MediaStream | null) => void;
  onScreen: (participantId: string, on: boolean) => void;
  onStatus: (text: string, tone?: MeetingStatusTone) => void;
  onMic: (on: boolean) => void;
  onMicError: (message: string) => void;
  onScreenSelf: (stream: MediaStream | null, on: boolean) => void;
  onEnded: (reason: string) => void;
  onMessage?: (message: MeetingChatMessage) => void;
  onHistory?: (messages: MeetingChatMessage[]) => void;
  onCursor?: (cursor: { participantId: string; screenId: string; x: number; y: number }) => void;
}

interface Peer {
  pc: RTCPeerConnection;
  audioSender: RTCRtpSender | null;
  videoSender: RTCRtpSender | null;
  pendingIce: RTCIceCandidateInit[];
  restartTimer: number;
  restartAttempts: number;
}

interface MeetingConnectionOptions {
  token: string;
  self: MeetingParticipant & { secret: string };
  participants: MeetingParticipant[];
  iceServers: RTCIceServer[];
  ws: string;
  callbacks: MeetingCallbacks;
}

const AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: { ideal: true },
  noiseSuppression: { ideal: true },
  autoGainControl: { ideal: true },
  channelCount: { ideal: 1 },
};

export class MeetingConnection {
  private readonly token: string;
  private readonly self: MeetingParticipant & { secret: string };
  private readonly iceServers: RTCIceServer[];
  private readonly wsPath: string;
  private readonly callbacks: MeetingCallbacks;

  private participants = new Map<string, MeetingParticipant>();
  private peers = new Map<string, Peer>();
  private ws: WebSocket | null = null;
  private localStream: MediaStream | null = null;
  private screenTrack: MediaStreamTrack | null = null;
  private screenStream: MediaStream | null = null;
  private offersInFlight = new Set<string>();
  private intentional = false;
  private closed = false;
  private reconnectAttempts = 0;
  private left = false;
  private reconnectTimer = 0;
  private fallbackTimer = 0;
  private wsOpen = false;
  private peerIssues = new Set<string>();
  private cursorPending: { screenId: string; x: number; y: number } | null = null;
  private cursorTimer = 0;
  private cursorSentAt = 0;

  constructor(options: MeetingConnectionOptions) {
    this.token = options.token;
    this.self = options.self;
    this.iceServers = options.iceServers;
    this.wsPath = options.ws;
    this.callbacks = options.callbacks;
    for (const participant of options.participants) {
      this.participants.set(participant.id, participant);
    }
    this.participants.set(this.self.id, this.self);
  }

  async start(withMic: boolean): Promise<void> {
    if (this.closed) return;
    this.connectSocket();
    // Вход без микрофона не запрашивает доступ. Даже при открытом системном
    // диалоге разрешений уже слышно тех, кто в комнате.
    if (withMic) await this.setMic(true);
  }

  /** Уровень голоса каждого собеседника (0..1) из уже получаемых аудиодорожек — без второго аудиовыхода. */
  speakerLevels(): Record<string, number> {
    const now = performance.now();
    const out: Record<string, number> = {};
    for (const [id, { pc }] of this.peers) {
      if (pc.connectionState !== 'connected') continue;
      const receiver = pc.getReceivers().find((r) => r.track.kind === 'audio');
      const sources = receiver?.getSynchronizationSources?.() ?? [];
      let level = 0;
      for (const s of sources) {
        if (now - s.timestamp < 520) level = Math.max(level, s.audioLevel ?? 0);
      }
      if (level > 0.015) out[id] = Math.min(1, level / 0.16);
    }
    return out;
  }

  speakingPeers(): string[] {
    return Object.entries(this.speakerLevels()).filter(([, level]) => level > 0.15).map(([id]) => id);
  }

  private emitParticipants(): void {
    this.callbacks.onParticipants(Array.from(this.participants.values()));
  }

  private connectSocket(): void {
    if (this.closed) return;
    window.clearTimeout(this.reconnectTimer);
    const url = this.wsPath.startsWith('ws') ? this.wsPath : `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}${this.wsPath}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onmessage = (event) => {
      try {
        this.handleEvent(JSON.parse(String(event.data)) as Record<string, unknown>);
      } catch { /* мусорный кадр не должен ронять звонок */ }
    };
    ws.onopen = () => {
      if (this.closed || ws !== this.ws) return;
      this.reconnectAttempts = 0;
      this.wsOpen = true;
      this.callbacks.onStatus('В звонке', 'ok');
    };
    ws.onerror = () => { /* onclose расскажет подробнее */ };
    ws.onclose = (event) => {
      if (ws === this.ws) this.wsOpen = false;
      if (this.intentional) return;
      if (event.code === 1008) {
        this.callbacks.onStatus('Встреча закончилась или доступ потерян', 'error');
        this.callbacks.onEnded('Встреча закончилась');
        return;
      }
      if (this.reconnectAttempts < 3) {
        this.reconnectAttempts += 1;
        this.callbacks.onStatus('Переподключаемся…', 'warn');
        this.reconnectTimer = window.setTimeout(() => this.connectSocket(), 1200);
      } else {
        this.callbacks.onStatus('Связь с комнатой потеряна. Обновите страницу.', 'error');
      }
    };
  }

  private handleEvent(event: Record<string, unknown>): void {
    const type = String(event.type || '');
    if (type === 'meeting_hello') {
      if (Array.isArray(event.messages)) {
        this.callbacks.onHistory?.(event.messages.filter((m): m is MeetingChatMessage => Boolean(m && typeof m === 'object' && (m as MeetingChatMessage).id)));
      }
      this.syncRoster(event.participants);
      this.offerToLowerIds();
      this.scheduleFallbackOffers();
      return;
    }
    if (type === 'meeting_message') {
      const message = event.message as MeetingChatMessage | undefined;
      if (message && typeof message === 'object' && message.id && message.text) {
        this.callbacks.onMessage?.(message);
      }
      return;
    }
    if (type === 'meeting_join') {
      this.syncRoster(event.participants);
      const participant = event.participant as MeetingParticipant | undefined;
      if (participant && this.self.id < participant.id) {
        // Не бьём offer сразу: новый участник ещё мог не успеть открыть WS.
        window.setTimeout(() => {
          if (!this.closed && this.participants.has(participant.id)) void this.offerTo(participant.id);
        }, 500);
      }
      this.scheduleFallbackOffers();
      return;
    }
    if (type === 'meeting_leave') {
      const id = String(event.participantId || '');
      if (!id || id === this.self.id) return;
      this.closePeer(id);
      this.participants.delete(id);
      this.emitParticipants();
      return;
    }
    if (type === 'meeting_screen') {
      const id = String(event.participantId || '');
      const on = Boolean(event.on);
      const participant = this.participants.get(id);
      if (participant) {
        this.participants.set(id, { ...participant, screenOn: on });
        this.emitParticipants();
        this.callbacks.onScreen(id, on);
      }
      return;
    }
    if (type === 'meeting_cursor') {
      const participantId = String(event.participantId || '');
      const screenId = String(event.screenId || '');
      const x = Number(event.x);
      const y = Number(event.y);
      if (!participantId || participantId === this.self.id || !Number.isFinite(x) || !Number.isFinite(y)) return;
      this.callbacks.onCursor?.({
        participantId,
        screenId,
        x: Math.max(0, Math.min(1, x)),
        y: Math.max(0, Math.min(1, y)),
      });
      return;
    }
    if (type === 'meeting_signal') {
      const from = String(event.from || '');
      const signalType = String(event.signalType || '');
      const payload = event.payload;
      if (!from || from === this.self.id) return;
      if (signalType === 'offer') void this.handleOffer(from, payload);
      else if (signalType === 'answer') void this.handleAnswer(from, payload);
      else if (signalType === 'ice') void this.handleIce(from, payload);
    }
  }

  private syncRoster(raw: unknown): void {
    if (!Array.isArray(raw)) return;
    const next = new Map<string, MeetingParticipant>();
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const participant = item as MeetingParticipant;
      if (!participant.id) continue;
      next.set(String(participant.id), {
        ...participant,
        id: String(participant.id),
        screenOn: Boolean(participant.screenOn),
      });
    }
    next.set(this.self.id, { ...this.self });
    for (const id of Array.from(this.participants.keys())) {
      if (!next.has(id)) this.closePeer(id);
    }
    this.participants = next;
    this.emitParticipants();
    // Экран могли включить, пока мы переподключались.
    for (const participant of next.values()) {
      if (participant.id !== this.self.id) this.callbacks.onScreen(participant.id, Boolean(participant.screenOn));
    }
  }

  private offerToLowerIds(): void {
    for (const participant of this.participants.values()) {
      if (participant.id !== this.self.id && this.self.id < participant.id) {
        void this.offerTo(participant.id);
      }
    }
  }

  /**
   * Если offer потерялся (вкладка/WS ещё не были готовы), через секунду
   * повторяем попытку для всех, с кем соединения так и нет. Одновременные
   * offer'ы безопасны: у «вежливой» стороны есть rollback.
   */
  private scheduleFallbackOffers(): void {
    window.clearTimeout(this.fallbackTimer);
    this.fallbackTimer = window.setTimeout(() => {
      if (this.closed) return;
      for (const participant of this.participants.values()) {
        if (participant.id !== this.self.id && !this.peers.has(participant.id)) {
          void this.offerTo(participant.id);
        }
      }
    }, 1200);
  }

  private ensurePeer(peerId: string, offerer: boolean): Peer {
    const existing = this.peers.get(peerId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers: this.iceServers, iceCandidatePoolSize: 2 });
    const peer: Peer = { pc, audioSender: null, videoSender: null, pendingIce: [], restartTimer: 0, restartAttempts: 0 };
    this.peers.set(peerId, peer);

    if (offerer) {
      const audio = pc.addTransceiver('audio', { direction: 'sendrecv' });
      peer.audioSender = audio.sender;
      const localAudio = this.localStream?.getAudioTracks()[0];
      if (localAudio) void audio.sender.replaceTrack(localAudio);
      const video = pc.addTransceiver('video', { direction: 'sendrecv' });
      peer.videoSender = video.sender;
      if (this.screenTrack) void video.sender.replaceTrack(this.screenTrack);
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) void this.sendSignal(peerId, 'ice', event.candidate.toJSON());
    };
    pc.ontrack = (event) => {
      const stream = event.streams[0] || new MediaStream([event.track]);
      if (event.track.kind === 'audio') {
        this.callbacks.onAudio(peerId, stream);
      } else {
        this.callbacks.onVideo(peerId, stream);
        event.track.addEventListener('unmute', () => this.callbacks.onVideo(peerId, stream));
      }
    };
    pc.onconnectionstatechange = () => {
      if (this.closed || this.peers.get(peerId) !== peer) return;
      const state = pc.connectionState;
      if (state === 'connected') {
        this.peerIssues.delete(peerId);
        peer.restartAttempts = 0;
        if (peer.restartTimer) { window.clearTimeout(peer.restartTimer); peer.restartTimer = 0; }
        this.syncPeerStatus();
      } else if (state === 'disconnected') {
        this.peerIssues.add(peerId);
        this.schedulePeerRestart(peerId, 2500);
        this.syncPeerStatus();
      } else if (state === 'failed') {
        this.peerIssues.add(peerId);
        this.schedulePeerRestart(peerId, 700);
        this.syncPeerStatus();
      }
    };
    pc.oniceconnectionstatechange = () => {
      if (this.closed || this.peers.get(peerId) !== peer) return;
      if (pc.iceConnectionState === 'failed') {
        this.peerIssues.add(peerId);
        this.schedulePeerRestart(peerId, 800);
        this.syncPeerStatus();
      }
    };
    return peer;
  }

  /**
   * Связь с одним участником могла просесть (сеть, сон телефона), пока остальные
   * на связи. Не показываем общий тревожный статус «связь потеряна» на всю встречу:
   * тихо перезапускаем ICE и пересобираем offer для этого участника, а шапку
   * возвращаем в «В звонке», как только связь восстановилась.
   */
  private syncPeerStatus(): void {
    if (this.closed || !this.wsOpen) return;
    if (!this.peerIssues.size) {
      this.callbacks.onStatus('В звонке', 'ok');
      return;
    }
    const anyConnected = Array.from(this.peers.values()).some((p) => p.pc.connectionState === 'connected');
    if (anyConnected) this.callbacks.onStatus('В звонке', 'ok');
    else this.callbacks.onStatus('Переподключаем связь…', 'warn');
  }

  private schedulePeerRestart(peerId: string, delay = 1200): void {
    if (this.closed) return;
    const peer = this.peers.get(peerId);
    if (!peer || peer.restartTimer) return;
    peer.restartTimer = window.setTimeout(() => {
      const current = this.peers.get(peerId);
      if (!current) return;
      current.restartTimer = 0;
      void this.restartPeer(peerId);
    }, delay);
  }

  private async restartPeer(peerId: string): Promise<void> {
    if (this.closed) return;
    const peer = this.peers.get(peerId);
    if (!peer || !this.participants.has(peerId)) return;
    if (peer.pc.connectionState === 'connected') {
      this.peerIssues.delete(peerId);
      peer.restartAttempts = 0;
      this.syncPeerStatus();
      return;
    }
    const attempt = peer.restartAttempts + 1;
    peer.restartAttempts = attempt;
    if (attempt > 3) {
      // Переговоры не помогли — собираем соединение с участником заново.
      this.closePeer(peerId);
      if (!this.closed && this.participants.has(peerId)) {
        window.setTimeout(() => {
          if (!this.closed && !this.peers.has(peerId) && this.participants.has(peerId)) void this.offerTo(peerId);
        }, 250);
      }
      return;
    }
    try {
      if (peer.pc.signalingState !== 'stable') {
        this.schedulePeerRestart(peerId, 1500);
        return;
      }
      const offer = await peer.pc.createOffer({ iceRestart: true });
      if (this.closed || this.peers.get(peerId) !== peer) return;
      await peer.pc.setLocalDescription(offer);
      if (this.closed || this.peers.get(peerId) !== peer) return;
      await this.sendSignal(peerId, 'offer', peer.pc.localDescription?.toJSON() ?? null);
      this.schedulePeerRestart(peerId, 4500);
    } catch {
      this.schedulePeerRestart(peerId, 2000);
    }
  }

  private async offerTo(peerId: string): Promise<void> {
    if (this.closed || !this.participants.has(peerId)) return;
    if (this.offersInFlight.has(peerId) || this.peers.has(peerId)) return;
    const peer = this.ensurePeer(peerId, true);
    if (peer.pc.signalingState !== 'stable') return;
    this.offersInFlight.add(peerId);
    try {
      const offer = await peer.pc.createOffer();
      await peer.pc.setLocalDescription(offer);
      await this.sendSignal(peerId, 'offer', peer.pc.localDescription?.toJSON() ?? null);
    } catch {
      this.closePeer(peerId);
    } finally {
      this.offersInFlight.delete(peerId);
    }
  }

  private async handleOffer(from: string, payload: unknown): Promise<void> {
    const sdp = this.asSessionDescription(payload);
    if (!sdp) return;
    const peer = this.ensurePeer(from, false);
    const pc = peer.pc;
    const polite = this.self.id > from;
    if (pc.signalingState === 'have-local-offer') {
      if (!polite) return;
      await pc.setLocalDescription({ type: 'rollback' }).catch(() => undefined);
    }
    if (pc.signalingState !== 'stable') return;
    try {
      await pc.setRemoteDescription(sdp);
      await this.attachLocalToTransceivers(peer);
      await this.flushIce(peer);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await this.sendSignal(from, 'answer', pc.localDescription?.toJSON() ?? null);
    } catch {
      this.closePeer(from);
    }
  }

  private async handleAnswer(from: string, payload: unknown): Promise<void> {
    const sdp = this.asSessionDescription(payload);
    const peer = this.peers.get(from);
    if (!sdp || !peer) return;
    try {
      await peer.pc.setRemoteDescription(sdp);
      await this.flushIce(peer);
    } catch { /* устаревший answer */ }
  }

  private async handleIce(from: string, payload: unknown): Promise<void> {
    const candidate = this.asCandidate(payload);
    if (!candidate) return;
    const peer = this.peers.get(from) || this.ensurePeer(from, false);
    if (!peer.pc.remoteDescription) peer.pendingIce.push(candidate);
    else await peer.pc.addIceCandidate(candidate).catch(() => undefined);
  }

  private async flushIce(peer: Peer): Promise<void> {
    const queued = peer.pendingIce;
    peer.pendingIce = [];
    for (const candidate of queued) {
      await peer.pc.addIceCandidate(candidate).catch(() => undefined);
    }
  }

  private async attachLocalToTransceivers(peer: Peer): Promise<void> {
    for (const transceiver of peer.pc.getTransceivers()) {
      const kind = transceiver.receiver.track?.kind;
      if (kind === 'audio') {
        // У answer-трансивера направление по умолчанию recvonly.
        // replaceTrack сам его не меняет — без sendrecv собеседник нас не слышит.
        transceiver.direction = 'sendrecv';
        peer.audioSender = transceiver.sender;
        const localAudio = this.localStream?.getAudioTracks()[0];
        if (localAudio) await transceiver.sender.replaceTrack(localAudio).catch(() => undefined);
      } else if (kind === 'video') {
        // sendrecv заранее: тогда демонстрация экрана включается replaceTrack
        // без повторной переговорки, даже если экран включает принимающая сторона.
        transceiver.direction = 'sendrecv';
        peer.videoSender = transceiver.sender;
        if (this.screenTrack) await transceiver.sender.replaceTrack(this.screenTrack).catch(() => undefined);
      }
    }
  }

  private asSessionDescription(payload: unknown): RTCSessionDescriptionInit | null {
    if (!payload || typeof payload !== 'object') return null;
    const value = payload as { type?: string; sdp?: string };
    if (!value.sdp || (value.type !== 'offer' && value.type !== 'answer')) return null;
    return { type: value.type, sdp: value.sdp };
  }

  private asCandidate(payload: unknown): RTCIceCandidateInit | null {
    if (!payload || typeof payload !== 'object') return null;
    const value = payload as RTCIceCandidateInit;
    return value.candidate ? value : null;
  }

  private async sendSignal(to: string, type: 'offer' | 'answer' | 'ice' | 'screen' | 'cursor', payload: Record<string, unknown> | RTCIceCandidateInit | RTCSessionDescriptionInit | null): Promise<void> {
    await meetingApi.signal(this.token, this.self.id, this.self.secret, {
      to,
      type,
      payload: payload as Record<string, unknown> | RTCIceCandidateInit,
    }).catch(() => undefined);
  }

  /**
   * Курсор зрителя на чужом экране: не чаще ~20 раз в секунду, последняя точка
   * досылается trailing-таймером. Свой экран не шлём — на нём виден настоящий курсор.
   */
  sendCursor(screenId: string, x: number, y: number): void {
    if (this.closed || !this.wsOpen || !screenId || screenId === this.self.id) return;
    this.cursorPending = {
      screenId,
      x: Math.max(0, Math.min(1, x)),
      y: Math.max(0, Math.min(1, y)),
    };
    if (this.cursorTimer) return;
    const flush = () => {
      this.cursorTimer = 0;
      const next = this.cursorPending;
      this.cursorPending = null;
      if (!next || this.closed) return;
      this.cursorSentAt = Date.now();
      void this.sendSignal('*', 'cursor', next);
    };
    const wait = Math.max(0, 50 - (Date.now() - this.cursorSentAt));
    if (wait <= 0) flush();
    else this.cursorTimer = window.setTimeout(flush, wait);
  }

  private closePeer(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    if (peer.restartTimer) window.clearTimeout(peer.restartTimer);
    this.peerIssues.delete(peerId);
    try { peer.pc.close(); } catch { /* уже закрыт */ }
    this.peers.delete(peerId);
    this.offersInFlight.delete(peerId);
    this.callbacks.onAudio(peerId, null);
    this.callbacks.onVideo(peerId, null);
  }

  private async ensureMic(): Promise<boolean> {
    if (this.closed) return false;
    const existing = this.localStream?.getAudioTracks().find((track) => track.readyState === 'live' && !track.muted);
    if (existing) return true;
    // Телефон погасил экран/забрал микрофон: дорожка осталась «live», но заглушена или оборвалась.
    const broken = this.localStream;
    if (broken) {
      broken.getTracks().forEach((track) => { try { track.stop(); } catch { /* уже остановлен */ } });
      this.localStream = null;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: AUDIO_CONSTRAINTS });
      if (this.closed) {
        stream.getTracks().forEach((track) => track.stop());
        return false;
      }
      this.localStream = stream;
      const track = stream.getAudioTracks()[0];
      track.onended = () => {
        if (this.closed || stream !== this.localStream) return;
        this.localStream = null;
        this.callbacks.onMic(false);
        this.callbacks.onMicError('Микрофон отключён. Подключите устройство и включите микрофон снова.');
      };
      for (const peer of this.peers.values()) {
        if (track && peer.audioSender) await peer.audioSender.replaceTrack(track).catch(() => undefined);
      }
      return true;
    } catch (error) {
      if (this.closed) return false;
      this.callbacks.onMic(false);
      this.callbacks.onMicError(error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'Нет доступа к микрофону. Разрешите доступ в настройках и попробуйте снова.'
        : 'Микрофон недоступен. Проверьте устройство. Вы по-прежнему можете слушать.');
      return false;
    }
  }

  async setMic(on: boolean): Promise<void> {
    if (on) {
      const ok = await this.ensureMic();
      if (!ok) return;
    }
    if (this.closed) return;
    const track = this.localStream?.getAudioTracks()[0];
    if (track) track.enabled = on;
    this.callbacks.onMic(!!track && on);
  }

  async startScreen(): Promise<boolean> {
    if (this.closed || !navigator.mediaDevices?.getDisplayMedia) return false;
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 15 } },
        audio: false,
      });
      const track = stream.getVideoTracks()[0];
      if (!track || this.closed) {
        stream.getTracks().forEach((t) => t.stop());
        return false;
      }
      this.screenTrack = track;
      this.screenStream = stream;
      track.onended = () => { void this.stopScreen(); };
      for (const peer of this.peers.values()) {
        if (peer.videoSender) await peer.videoSender.replaceTrack(track).catch(() => undefined);
      }
      if (this.closed || this.screenTrack !== track) return false;
      this.callbacks.onScreenSelf(stream, true);
      await this.sendSignal('*', 'screen', { on: true });
      return true;
    } catch {
      return false;
    }
  }

  async stopScreen(): Promise<void> {
    const track = this.screenTrack;
    this.screenTrack = null;
    for (const peer of this.peers.values()) {
      if (peer.videoSender) await peer.videoSender.replaceTrack(null).catch(() => undefined);
    }
    this.screenStream?.getTracks().forEach((item) => item.stop());
    this.screenStream = null;
    track?.stop();
    this.callbacks.onScreenSelf(null, false);
    await this.sendSignal('*', 'screen', { on: false });
  }

  leave(): void {
    this.close(true);
  }

  /** Закрыть локальные ресурсы. leave=true — ещё и выйти из комнаты на сервере. */
  close(leave: boolean): void {
    this.intentional = true;
    this.closed = true;
    this.wsOpen = false;
    this.peerIssues.clear();
    window.clearTimeout(this.reconnectTimer);
    window.clearTimeout(this.fallbackTimer);
    window.clearTimeout(this.cursorTimer);
    this.cursorTimer = 0;
    this.cursorPending = null;
    if (leave && !this.left) {
      this.left = true;
      void meetingApi.leave(this.token, this.self.id, this.self.secret, true);
    }
    try { this.ws?.close(); } catch { /* уже закрыт */ }
    this.ws = null;
    for (const peerId of Array.from(this.peers.keys())) this.closePeer(peerId);
    this.localStream?.getTracks().forEach((track) => track.stop());
    this.localStream = null;
    this.screenStream?.getTracks().forEach((track) => track.stop());
    this.screenStream = null;
    this.screenTrack?.stop();
    this.screenTrack = null;
  }
}
