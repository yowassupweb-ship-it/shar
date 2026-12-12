import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { ChevronUp, Mic, MicOff, Minus, Phone, PhoneOff, SlidersHorizontal, Video, VideoOff, Volume2, VolumeX, X } from 'lucide-react';
import { Avatar } from '@/shared/ui/Avatar';
import { Menu, MenuItem } from '@/shared/ui/overlay';
import { isLoopbackLabel, useCallStore, startCallEvents, stopCallEvents } from './store';
import CallPulse from './CallPulse';
import { callDesktop } from './desktop';
import type { PulseMode } from './pulse';
import type { CallPeer } from './types';
import './calls.css';

type SinkableMedia = HTMLMediaElement & { setSinkId?: (id: string) => Promise<void>; sinkId?: string };
type CallAudioStateBridge = {
  inputId: string | null;
  outputId: string | null;
  speakerOn: boolean;
};
type CallAudioWindow = Window & {
  __sharCallSetAudioInput?: (id: string | null) => void;
  __sharCallSetAudioOutput?: (id: string | null) => void;
  __sharCallSetSpeaker?: (on: boolean) => void;
  __sharCallAudioState?: () => CallAudioStateBridge;
};

function canSelectSink(): boolean {
  return typeof HTMLMediaElement !== 'undefined'
    && typeof (HTMLMediaElement.prototype as SinkableMedia).setSinkId === 'function';
}

function hasAudioSession(): boolean {
  return !!(navigator as Navigator & { audioSession?: unknown }).audioSession;
}

/**
 * Окно звонка поверх любого раздела. Три состояния, как в Telegram:
 * входящий вызов, окно разговора и свёрнутая полоска. Ничего не блокирует
 * приложение: разговор продолжается, даже если уйти в другую вкладку Шара.
 */
export default function CallLayer() {
  const phase = useCallStore((s) => s.phase);
  const desktop = useCallStore((s) => s.desktop);
  const minimized = useCallStore((s) => s.minimized);
  const remoteStream = useCallStore((s) => s.remoteStream);
  const speakerOn = useCallStore((s) => s.speakerOn);

  useEffect(() => {
    startCallEvents();
    return () => stopCallEvents();
  }, []);

  // Мост для окна звонка Shar OS: оно не имеет доступа к микрофону (file://),
  // поэтому список устройств и переключение делает главное окно, а окно звонка
  // только показывает нативное меню.
  useEffect(() => {
    const bridge = window as CallAudioWindow;
    bridge.__sharCallSetAudioInput = (id) => { void useCallStore.getState().setAudioInput(id); };
    bridge.__sharCallSetAudioOutput = (id) => { useCallStore.getState().setAudioOutput(id); };
    bridge.__sharCallSetSpeaker = (on) => { void useCallStore.getState().setSpeakerOn(on); };
    bridge.__sharCallAudioState = () => {
      const s = useCallStore.getState();
      return { inputId: s.audioInputId, outputId: s.audioOutputId, speakerOn: s.speakerOn };
    };
    return () => {
      delete bridge.__sharCallSetAudioInput;
      delete bridge.__sharCallSetAudioOutput;
      delete bridge.__sharCallSetSpeaker;
      delete bridge.__sharCallAudioState;
    };
  }, []);

  // Safari держит звонок в режиме play-and-record (ушной динамик). Для видео
  // сразу просим динамик — как в Telegram; для голосового ждём кнопку.
  useEffect(() => {
    if (phase !== 'active' || !speakerOn) return;
    void useCallStore.getState().setSpeakerOn(true);
  }, [phase, speakerOn]);

  // Держим экран включённым во время разговора: как в Telegram, телефон не
  // гаснет посреди звонка. Браузер сам отпустит lock, когда вкладка уйдёт в фон.
  useEffect(() => {
    if (phase !== 'active' || typeof navigator === 'undefined') return undefined;
    type WakeLockSentinel = { release: () => Promise<void> };
    type WakeLockNavigator = Navigator & { wakeLock?: { request: (type: string) => Promise<WakeLockSentinel> } };
    let lock: WakeLockSentinel | null = null;
    let cancelled = false;
    const request = async () => {
      const wakeLock = (navigator as WakeLockNavigator).wakeLock;
      if (!wakeLock) return;
      try {
        const next = await wakeLock.request('screen');
        if (cancelled) { void next.release().catch(() => undefined); return; }
        lock = next;
      } catch { /* не поддерживается или нет разрешения */ }
    };
    void request();
    const onVisible = () => { if (document.visibilityState === 'visible' && !lock) void request(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      if (lock) void lock.release().catch(() => undefined);
    };
  }, [phase]);

  if (phase === 'idle') return null;

  // В Shar OS звук разговора живёт в главном окне, а карточки там нет —
  // отдельный невидимый <audio> держит удалённый поток, иначе звонок «немой».
  const sink = desktop && remoteStream ? <RemoteAudioSink stream={remoteStream} /> : null;

  // В Shar OS разговор живёт в отдельном окне. В приложении остаётся только
  // свёрнутый в островок звонок — когда окно свернули, как в Telegram.
  if (desktop) {
    if (!minimized || phase === 'ended') return sink;
    return (
      <>
        {sink}
        <div className="shcall-layer" aria-live="polite">
          <CallIsland />
        </div>
      </>
    );
  }

  return (
    <div className="shcall-layer" aria-live="polite">
      {phase === 'incoming' ? <IncomingCall /> : <ActiveCall />}
    </div>
  );
}

function RemoteAudioSink({ stream }: { stream: MediaStream }) {
  return <RemoteMedia stream={stream} className="shcall-audio-sink" />;
}

/**
 * Один и тот же удалённый поток играет либо <audio>, либо <video>. На телефоне
 * без setSinkId/AudioSession <video> — единственный способ увести звук из
 * ушного динамика в громкую связь. setSinkId применяем к любому из элементов.
 */
function RemoteMedia({ stream, video, className }: { stream: MediaStream; video?: boolean; className?: string }) {
  const outputId = useCallStore((s) => s.audioOutputId);
  const speakerOn = useCallStore((s) => s.speakerOn);
  const [el, setEl] = useState<HTMLMediaElement | null>(null);
  const forceVideo = !video && speakerOn && !canSelectSink() && !hasAudioSession();

  useEffect(() => {
    if (!el || !stream) return undefined;
    const local = useCallStore.getState().localStream;
    // Ни при каких обстоятельствах не выводим свой микрофон: это и есть
    // «я слышу себя». Если поток вдруг оказался локальным — молчим.
    if (local && stream.getTracks().some((t) => local.getTracks().some((lt) => lt.id === t.id))) {
      console.warn('[CallAudioSink]', 'local-stream-blocked');
      return undefined;
    }
    el.srcObject = stream;
    el.muted = false;
    el.volume = 1;
    let cancelled = false;
    console.info('[CallAudioSink]', 'stream', JSON.stringify({
      tracks: stream.getTracks().map((t) => `${t.kind}:${t.readyState}`),
      sink: outputId || 'default',
    }));

    const start = () => {
      // autoplay в Electron обычно срабатывает сам, но после сна/переключения
      // окна или при заблокированном автоплее нужен явный повтор.
      void el.play?.().then(() => {
        if (!cancelled) console.info('[CallAudioSink]', 'playing', JSON.stringify({ paused: el.paused, volume: el.volume }));
      }).catch((err: unknown) => {
        if (!cancelled) console.warn('[CallAudioSink]', 'play failed', (err as { name?: string })?.name || String(err));
      });
    };
    const applySink = async () => {
      const sinkable = el as SinkableMedia;
      if (typeof sinkable.setSinkId !== 'function') return;
      try {
        await sinkable.setSinkId(outputId || '');
        if (!cancelled) console.info('[CallAudioSink]', 'sink', JSON.stringify({ sinkId: sinkable.sinkId || 'default' }));
      } catch (err) {
        if (!cancelled) console.warn('[CallAudioSink]', 'sink failed', (err as { name?: string })?.name || String(err));
        // Устройство исчезло (отключили наушники) — возвращаемся к системному.
        try { await sinkable.setSinkId(''); } catch { /* уже некуда */ }
      }
    };
    const onPlaying = () => {
      console.info('[CallAudioSink]', 'onplaying', JSON.stringify({ paused: el.paused, volume: el.volume }));
    };
    const onError = () => {
      console.warn('[CallAudioSink]', 'error', JSON.stringify({ code: el.error?.code, message: el.error?.message }));
    };
    el.addEventListener('playing', onPlaying);
    el.addEventListener('error', onError);
    void applySink().then(start, start);
    // Если браузер всё-таки заблокировал автоплей — включаем после первого жеста.
    const retry = () => start();
    window.addEventListener('pointerdown', retry, { once: true });
    window.addEventListener('keydown', retry, { once: true });

    return () => {
      cancelled = true;
      el.removeEventListener('playing', onPlaying);
      el.removeEventListener('error', onError);
      window.removeEventListener('pointerdown', retry);
      window.removeEventListener('keydown', retry);
      try { el.pause(); } catch { /* уже остановлен */ }
      if (el.srcObject === stream) el.srcObject = null;
    };
  }, [el, stream, outputId]);

  if (video || forceVideo) {
    return <video ref={(node) => setEl(node)} className={className} autoPlay playsInline />;
  }
  return <audio ref={(node) => setEl(node)} className={className} autoPlay playsInline />;
}

function IncomingCall() {
  const peer = useCallStore((s) => s.incomingFrom);
  const kind = useCallStore((s) => s.kind);
  const accept = useCallStore((s) => s.acceptIncoming);
  const decline = useCallStore((s) => s.declineIncoming);
  if (!peer) return null;
  return (
    <div className="shcall-incoming" role="dialog" aria-modal="true" aria-label="Входящий звонок">
      <div className="shcall-incoming-card">
        <CallAvatar peer={peer} mode="ringing" size={92} />
        <div className="shcall-incoming-text">
          <b>{peer.name}</b>
          <span>{kind === 'video' ? 'Входящий видеозвонок' : 'Входящий звонок'}</span>
        </div>
        <div className="shcall-incoming-actions">
          <button type="button" className="shcall-round shcall-decline" onClick={() => decline()} aria-label="Отклонить" title="Отклонить">
            <PhoneOff size={22} />
          </button>
          <button type="button" className="shcall-round shcall-accept" onClick={() => void accept()} aria-label="Принять" title="Принять">
            {kind === 'video' ? <Video size={22} /> : <Phone size={22} />}
          </button>
        </div>
      </div>
    </div>
  );
}

function ActiveCall() {
  const minimized = useCallStore((s) => s.minimized);
  const phase = useCallStore((s) => s.phase);
  if (phase === 'ended') return <CallCard />;
  return minimized ? <CallIsland /> : <CallCard />;
}

function CallCard() {
  const st = useCallStore();
  const elapsed = useElapsed(st.startedAt, st.endedAt);
  const localVideo = useRef<HTMLVideoElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const offset = st.cardOffset;
  const setOffset = st.setCardOffset;
  const [dragging, setDragging] = useState(false);

  const startDrag = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    if (window.matchMedia('(max-width: 759.98px)').matches) return;
    const el = card.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const start = {
      id: e.pointerId, sx: e.clientX, sy: e.clientY, bx: offset.x, by: offset.y,
      baseLeft: r.left - offset.x, baseTop: r.top - offset.y, w: r.width, h: r.height,
    };
    setDragging(true);
    e.preventDefault();

    // Слушаем окно, а не заголовок: при захвате указателя события уходят с
    // заголовка и прежний вариант «замирал» после первого движения.
    const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), Math.max(min, max));
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== start.id) return;
      const x = clamp(start.bx + ev.clientX - start.sx, 8 - start.baseLeft, window.innerWidth - 8 - start.baseLeft - start.w);
      const y = clamp(start.by + ev.clientY - start.sy, 8 - start.baseTop, window.innerHeight - 8 - start.baseTop - start.h);
      setOffset(x, y);
    };
    const stop = (ev: PointerEvent) => {
      if (ev.pointerId !== start.id) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      setDragging(false);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  };

  useEffect(() => { if (localVideo.current && st.localStream) localVideo.current.srcObject = st.localStream; }, [st.localStream]);

  if (!st.peer) return null;
  const video = st.kind === 'video';
  const ended = st.phase === 'ended';
  const status = ended
    ? (st.error || 'Звонок завершён')
    : st.phase === 'outgoing' ? 'Звоним…'
      : st.phase === 'connecting' ? 'Соединяем…'
        : st.connection === 'connected' ? formatDuration(elapsed)
          : st.connection === 'disconnected' || st.connection === 'failed' ? 'Переподключение…'
            : 'На связи…';
  const qualityLabel = st.quality === 'poor' ? 'Плохая связь'
    : st.quality === 'ok' ? 'Средняя связь'
      : 'Хорошая связь';
  const pulseMode: PulseMode = st.phase === 'active' && st.connection === 'connected'
    ? 'speaking'
    : st.phase === 'ended' ? 'idle' : 'ringing';

  return (
    <div
      ref={card}
      className={`shcall-card${video ? ' shcall-card-video' : ''}`}
      data-phase={st.phase}
      data-dragging={dragging || undefined}
      style={{ '--drag-x': `${offset.x}px`, '--drag-y': `${offset.y}px` } as CSSProperties}
      role="dialog"
      aria-label="Звонок"
    >
      <header
        className="shcall-head"
        onPointerDown={startDrag}
      >
        <span className="shcall-head-text">
          <b>{st.peer.name}</b>
          <span className="shcall-status" data-live={st.phase === 'active' ? 'true' : undefined}>
            {status}
            {!ended && st.phase === 'active' && st.quality !== 'unknown' && (
              <span
                className={`shcall-quality shcall-quality-${st.quality}`}
                role="img"
                aria-label={qualityLabel}
                title={qualityLabel}
              >
                <i /><i /><i />
              </span>
            )}
          </span>
        </span>
        {!ended && (
          <span className="shcall-head-actions">
            <button type="button" className="shcall-icon" onClick={() => st.toggleMinimized(true)} aria-label="Свернуть звонок" title="Свернуть">
              <Minus size={16} />
            </button>
            <button type="button" className="shcall-icon" onClick={st.hangup} aria-label="Завершить звонок" title="Завершить">
              <X size={16} />
            </button>
          </span>
        )}
      </header>

      <div className="shcall-stage">
        {video ? (
          <>
            {st.remoteStream && <RemoteMedia stream={st.remoteStream} video className="shcall-remote" />}
            {(!st.remoteStream || st.connection !== 'connected') && (
              <StagePeer peer={st.peer} mode={pulseMode} stream={st.remoteStream} />
            )}
            <video ref={localVideo} className="shcall-local" autoPlay playsInline muted data-hidden={!st.camOn || undefined} />
          </>
        ) : (
          <>
            {st.remoteStream && <RemoteMedia stream={st.remoteStream} className="shcall-audio-sink" />}
            <StagePeer peer={st.peer} mode={pulseMode} stream={st.remoteStream} />
          </>
        )}
      </div>

      {!ended && (
        <div className="shcall-controls">
          <button type="button" className="shcall-round" data-on={st.micOn || undefined} onClick={st.toggleMic}
            aria-label={st.micOn ? 'Выключить микрофон' : 'Включить микрофон'} title={st.micOn ? 'Выключить микрофон' : 'Включить микрофон'}>
            {st.micOn ? <Mic size={20} /> : <MicOff size={20} />}
          </button>
          {video && (
            <button type="button" className="shcall-round" data-on={st.camOn || undefined} onClick={st.toggleCam}
              aria-label={st.camOn ? 'Выключить камеру' : 'Включить камеру'} title={st.camOn ? 'Выключить камеру' : 'Включить камеру'}>
              {st.camOn ? <Video size={20} /> : <VideoOff size={20} />}
            </button>
          )}
          <CallSpeakerButton />
          <CallAudioMenu />
          <button type="button" className="shcall-round shcall-hangup" onClick={st.hangup} aria-label="Завершить звонок" title="Завершить">
            <PhoneOff size={22} />
          </button>
        </div>
      )}
    </div>
  );
}

function CallSpeakerButton() {
  const speakerOn = useCallStore((s) => s.speakerOn);
  const setSpeakerOn = useCallStore((s) => s.setSpeakerOn);
  return (
    <button
      type="button"
      className="shcall-round shcall-speaker"
      data-on={speakerOn || undefined}
      onClick={() => void setSpeakerOn(!speakerOn)}
      aria-label={speakerOn ? 'Выключить громкую связь' : 'Включить громкую связь'}
      title={speakerOn ? 'Выключить громкую связь' : 'Громкая связь'}
    >
      {speakerOn ? <Volume2 size={20} /> : <VolumeX size={20} />}
    </button>
  );
}

/**
 * Микрофон и выход звука. На телефоне — ещё и громкая связь. Список берём
 * после разрешения на микрофон, поэтому названия устройств уже человеческие;
 * «захват звука» помечаем отдельно — именно он даёт «слышу себя».
 */
function CallAudioMenu({ className = 'shcall-round', iconSize = 20 }: { className?: string; iconSize?: number }) {
  const st = useCallStore();
  const mobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const [devices, setDevices] = useState<{ inputs: MediaDeviceInfo[]; outputs: MediaDeviceInfo[] }>({ inputs: [], outputs: [] });
  const btn = useRef<HTMLButtonElement>(null);

  const refresh = async () => {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      setDevices({
        inputs: all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications'),
        outputs: all.filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default' && d.deviceId !== 'communications'),
      });
    } catch {
      setDevices({ inputs: [], outputs: [] });
    }
  };

  const toggle = () => {
    if (!open) void refresh();
    setOpen((value) => !value);
  };

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={className}
        onClick={toggle}
        aria-label="Звук звонка"
        title="Звук звонка"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <SlidersHorizontal size={iconSize} />
      </button>
      {open && btn.current && (
        <Menu
          anchor={{ element: btn.current, align: 'end', side: 'above' }}
          onClose={() => setOpen(false)}
          label="Звук звонка"
          compact
        >
          <div className="nx-menu-label">Микрофон</div>
          <MenuItem checked={!st.audioInputId} onSelect={() => { void st.setAudioInput(null); setOpen(false); }}>
            Системный по умолчанию
          </MenuItem>
          {devices.inputs.map((d) => (
            <MenuItem
              key={d.deviceId}
              checked={st.audioInputId === d.deviceId}
              onSelect={() => { void st.setAudioInput(d.deviceId); setOpen(false); }}
            >
              {d.label || 'Микрофон'}
              {isLoopbackLabel(d.label) && <span className="shcall-device-note">захват звука</span>}
            </MenuItem>
          ))}
          {canSelectSink() && (
            <>
              <div className="nx-menu-sep" />
              <div className="nx-menu-label">Звук</div>
              <MenuItem checked={!st.audioOutputId} onSelect={() => { st.setAudioOutput(null); setOpen(false); }}>
                Системный по умолчанию
              </MenuItem>
              {devices.outputs.map((d) => (
                <MenuItem
                  key={d.deviceId}
                  checked={st.audioOutputId === d.deviceId}
                  onSelect={() => { st.setAudioOutput(d.deviceId); setOpen(false); }}
                >
                  {d.label || 'Устройство'}
                </MenuItem>
              ))}
            </>
          )}
          {(mobile || !canSelectSink()) && (
            <>
              <div className="nx-menu-sep" />
              <MenuItem
                icon={st.speakerOn ? <Volume2 size={16} /> : <VolumeX size={16} />}
                onSelect={() => { void st.setSpeakerOn(!st.speakerOn); setOpen(false); }}
              >
                {st.speakerOn ? 'Выключить громкую связь' : 'Громкая связь'}
              </MenuItem>
            </>
          )}
          {!devices.inputs.length && !devices.outputs.length && (
            <div className="nx-menu-label">Список устройств появится после разрешения на микрофон</div>
          )}
        </Menu>
      )}
    </>
  );
}

function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(() => typeof window !== 'undefined'
    && (window.matchMedia('(pointer: coarse)').matches || window.innerWidth < 760));
  useEffect(() => {
    const query = window.matchMedia('(pointer: coarse)');
    const update = () => setMobile(query.matches || window.innerWidth < 760);
    update();
    query.addEventListener?.('change', update);
    window.addEventListener('resize', update);
    return () => {
      query.removeEventListener?.('change', update);
      window.removeEventListener('resize', update);
    };
  }, []);
  return mobile;
}

/**
 * Островок свёрнутого звонка. В Shar OS он заменяет свёрнутое отдельное окно,
 * в браузере — свёрнутую карточку разговора. Входящий можно принять отсюда же.
 */
function CallIsland() {
  const st = useCallStore();
  const elapsed = useElapsed(st.startedAt, st.endedAt);
  const peer = st.incomingFrom || st.peer;
  if (!peer) return null;

  const incoming = st.phase === 'incoming';
  const subtitle = incoming
    ? (st.kind === 'video' ? 'Входящий видеозвонок' : 'Входящий звонок')
    : st.startedAt ? formatDuration(elapsed)
      : st.phase === 'connecting' ? 'Соединяем…'
        : st.phase === 'outgoing' ? 'Звоним…' : 'Звонок';

  const restore = () => {
    if (st.desktop) callDesktop()?.restore();
    st.toggleMinimized(false);
  };
  const answer = () => {
    // В Electron окно само пришлёт действие «answer», чтобы принять звонок
    // мог ровно один раз и та же кнопка вела себя одинаково в обоих окнах.
    if (st.desktop) callDesktop()?.islandAction('answer');
    else void st.acceptIncoming();
  };
  const decline = () => {
    if (st.desktop) callDesktop()?.islandAction('hangup');
    else st.declineIncoming();
  };

  return (
    <div className="shcall-bar" role="toolbar" aria-label="Звонок свёрнут">
      <button type="button" className="shcall-bar-main" onClick={restore} aria-label={incoming ? 'Открыть входящий звонок' : 'Развернуть звонок'}>
        <Avatar name={peer.name} seed={peer.id} src={peer.avatar} person size={28} />
        <span className="shcall-bar-text">
          <b>{peer.name}</b>
          <span>{subtitle}</span>
        </span>
        {!incoming && <ChevronUp size={16} aria-hidden="true" />}
      </button>
      {incoming ? (
        <>
          <button type="button" className="shcall-icon shcall-bar-decline" onClick={decline} aria-label="Отклонить" title="Отклонить">
            <PhoneOff size={16} />
          </button>
          <button type="button" className="shcall-icon shcall-bar-accept" onClick={answer} aria-label="Принять" title="Принять">
            <Phone size={16} />
          </button>
        </>
      ) : (
        <>
          <button type="button" className="shcall-icon" onClick={st.toggleMic} aria-label={st.micOn ? 'Выключить микрофон' : 'Включить микрофон'}>
            {st.micOn ? <Mic size={16} /> : <MicOff size={16} />}
          </button>
          <CallAudioMenu className="shcall-icon" iconSize={16} />
          <button type="button" className="shcall-icon shcall-bar-end" onClick={st.hangup} aria-label="Завершить звонок">
            <PhoneOff size={16} />
          </button>
        </>
      )}
    </div>
  );
}

function CallAvatar({ peer, mode, stream, size }: {
  peer: CallPeer; mode: PulseMode; stream?: MediaStream | null; size: number;
}) {
  return (
    <div className="shcall-avatar" style={{ '--call-avatar': `${size}px` } as CSSProperties}>
      <CallPulse mode={mode} stream={stream} />
      <Avatar name={peer.name} seed={peer.id} src={peer.avatar} person size={size} />
    </div>
  );
}

function StagePeer({ peer, mode, stream }: { peer: CallPeer; mode: PulseMode; stream?: MediaStream | null }) {
  return <CallAvatar peer={peer} mode={mode} stream={stream} size={108} />;
}

function useElapsed(startedAt: number | null, endedAt: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!startedAt || endedAt) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt, endedAt]);
  if (!startedAt) return 0;
  return Math.max(0, Math.floor(((endedAt || now) - startedAt) / 1000));
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m >= 60) return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}
