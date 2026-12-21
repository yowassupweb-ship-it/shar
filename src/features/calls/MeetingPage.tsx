import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import {
  Check, Link2, Mic, MicOff, MonitorOff, MonitorUp, PhoneOff, UserPlus, Volume2, VolumeX, X,
} from 'lucide-react';
import { Avatar } from '@/shared/ui/Avatar';
import { MeetingClock, MeetingStage } from './MeetingStage';
import { plural } from '@/shared/ui/format';
import { showToast } from '@/shared/ui/Toast';
import { meetingApi, meetingLink, MeetingError, type MeetingInfo, type MeetingJoin, type MeetingParticipant } from './meetingApi';
import { MeetingConnection, type MeetingStatusTone } from './meetingRoom';
import MeetingInviteDialog from './MeetingInviteDialog';
import {
  applySink, applySinkToAll, canSelectSink, getAudioOutputsInfo, isIOSDevice, nudgeIOSReceiverRoute,
  primeIOSAudioCompanion, refreshAudioOutputs, registerAudioMedia, resetAudioRoute, routeTargetForSpeaker,
  withIOSPlaybackStream, type AudioOutputsInfo,
} from './audioRoute';
import './meeting.css';

/**
 * Публичная встреча по ссылке `/call/<токен>`.
 *
 * Открывается без входа в Шар. Сотрудник входит под своим именем, гость
 * вводит имя — и оба попадают в один mesh-звонок. Ссылку можно скопировать
 * и отправить в чат или письмом, как ссылку на файл.
 */
export default function MeetingPage() {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const [info, setInfo] = useState<MeetingInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [joining, setJoining] = useState(false);
  const [linked, setLinked] = useState(false);
  const [session, setSession] = useState<MeetingJoin | null>(null);
  const [withMic, setWithMic] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const joinRequest = useRef<symbol | null>(null);
  const full = !!info?.maxParticipants && info.participantCount >= info.maxParticipants;

  // Выход из звонка — не только из комнаты, но и со страницы встречи: в приложении у неё нет адресной строки
  // и браузерной кнопки «назад», поэтому без явной кнопки со страницы было не выбраться.
  const exit = useCallback(() => navigate('/'), [navigate]);
  useEffect(() => {
    if (session) return undefined;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) exit(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [session, exit]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setInfo(null);
    setError('');
    meetingApi.info(token)
      .then((meeting) => {
        if (!alive) return;
        setInfo(meeting);
        if (meeting.me?.name) setName(meeting.me.name);
        document.title = `${meeting.title} — звонок Шара`;
      })
      .catch((err) => {
        if (!alive) return;
        setError(err instanceof MeetingError ? err.message : 'Не удалось открыть встречу');
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; joinRequest.current = null; document.title = 'Шар'; };
  }, [token, attempt]);

  const onLeave = useCallback(() => {
    setSession(null);
    setWithMic(false);
    void meetingApi.info(token).then(setInfo).catch(() => undefined);
  }, [token]);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(meetingLink(token));
      setLinked(true);
      window.setTimeout(() => setLinked(false), 1800);
    } catch {
      showToast('Не удалось скопировать ссылку', 'error');
    }
  }, [token]);

  const join = async () => {
    if (!info || joining || full || joinRequest.current) return;
    if (!info.me && !name.trim()) {
      setError('Введите имя, чтобы войти');
      return;
    }
    // Жест нажатия ещё активен: готовим тихий трек для маршрута звука на iOS.
    primeIOSAudioCompanion();
    const request = Symbol();
    joinRequest.current = request;
    setJoining(true);
    setError('');
    try {
      const joined = await meetingApi.join(token, name.trim());
      if (joinRequest.current !== request) {
        void meetingApi.leave(token, joined.participant.id, joined.participant.secret, true);
        return;
      }
      setSession(joined);
    } catch (err) {
      setError(err instanceof MeetingError ? err.message : 'Не удалось войти в звонок');
    } finally {
      if (joinRequest.current === request) {
        joinRequest.current = null;
        setJoining(false);
      }
    }
  };

  if (loading) {
    return (
      <div className="mcall mcall-landing">
        <div className="mcall-card mcall-wait" role="status" aria-busy="true">
          <img src="/logo-shar-120.png" alt="" width={32} height={32} />
          <p className="mcall-hint">Открываем встречу…</p>
        </div>
      </div>
    );
  }

  if (!info) {
    return (
      <div className="mcall mcall-landing">
        <div className="mcall-card">
          <div className="mcall-brand"><img src="/logo-shar-120.png" alt="" width={24} height={24} /><b>Шар · звонок</b></div>
          <h1>Встреча не открылась</h1>
          <p className="mcall-hint">{error || 'Ссылка устарела или встреча закончилась.'}</p>
          <div className="mcall-landing-actions">
            <button className="mcall-primary" type="button" onClick={() => setAttempt((n) => n + 1)}>Попробовать снова</button>
            <a className="mcall-ghost" href="/">Открыть Шар</a>
          </div>
        </div>
      </div>
    );
  }

  if (session) {
    return (
      <MeetingRoom
        token={token}
        session={session}
        withMic={withMic}
        onLeave={onLeave}
      />
    );
  }

  return (
    <div className="mcall mcall-landing">
      <div className="mcall-card">
        <button type="button" className="mcall-close" onClick={exit} aria-label="Закрыть звонок и вернуться в Шар" title="Закрыть (Esc)"><X size={18} /></button>
        <div className="mcall-brand"><img src="/logo-shar-120.png" alt="" width={26} height={26} /><b>Шар · конференция</b></div>
        <h1>{info.title}</h1>
        <p className="mcall-hint">
          {info.creatorName && `Организатор · ${info.creatorName}`}
        </p>
        <div className="mcall-presence" data-live={info.active || undefined}>
          {info.participantCount ? `В комнате ${info.participantCount} ${plural(info.participantCount, ['участник', 'участника', 'участников'])}` : 'Пока никого нет'}
        </div>
        {info.me ? (
          <div className="mcall-me"><Avatar name={info.me.name} seed={info.me.id} size={36} person />
            <div><span>Вы войдёте как</span><b>{info.me.name}</b></div>
          </div>
        ) : (
          <label className="mcall-field">
            <span>Ваше имя</span>
            <input
              value={name}
              onChange={(event) => { setName(event.target.value); setError(''); }}
              onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void join(); }}
              placeholder="Как вас представить"
              maxLength={60}
              autoFocus
            />
          </label>
        )}
        <button type="button" className="mcall-preflight" role="switch" aria-checked={withMic}
          aria-label="Микрофон при входе" disabled={joining || full} onClick={() => setWithMic((value) => !value)}>
          {withMic ? <Mic size={19} /> : <MicOff size={19} />}
          <span>{withMic ? 'Войти с микрофоном' : 'Войти без микрофона'}</span>
          <i aria-hidden="true" />
        </button>
        {error && <p className="mcall-error" role="alert">{error}</p>}
        <div className="mcall-landing-actions">
          <button type="button" className="mcall-primary" disabled={joining || full || (!info.me && !name.trim())} onClick={() => void join()}>
            {full ? 'В комнате нет мест' : joining ? 'Подключаемся…' : 'Присоединиться'}
          </button>
          {full && <button type="button" className="mcall-ghost" onClick={() => setAttempt((n) => n + 1)}>Проверить свободные места</button>}
          <button type="button" className="mcall-ghost" onClick={() => void copy()} data-linked={linked || undefined}>
            {linked ? <Check size={16} /> : <Link2 size={16} />}
            {linked ? 'Ссылка скопирована' : 'Скопировать ссылку'}
          </button>
        </div>
        <p className="mcall-note">По ссылке можно войти без аккаунта в Шаре.</p>
        <button type="button" className="mcall-back" onClick={exit}>Вернуться в Шар</button>
      </div>
    </div>
  );
}

function MeetingRoom({ token, session, withMic, onLeave }: { token: string; session: MeetingJoin; withMic: boolean; onLeave: () => void }) {
  const [participants, setParticipants] = useState<MeetingParticipant[]>(() => {
    const map = new Map<string, MeetingParticipant>();
    for (const participant of session.participants) map.set(participant.id, participant);
    map.set(session.participant.id, session.participant);
    return Array.from(map.values());
  });
  const [audio, setAudio] = useState<Record<string, MediaStream>>({});
  const [video, setVideo] = useState<Record<string, MediaStream>>({});
  const [micOn, setMicOn] = useState(false);
  const [micBusy, setMicBusy] = useState(withMic);
  const [micIssue, setMicIssue] = useState('');
  const [screenBusy, setScreenBusy] = useState(false);
  const canShare = typeof navigator.mediaDevices?.getDisplayMedia === 'function';
  const [screenOn, setScreenOn] = useState(false);
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null);
  const [speakerOn, setSpeakerOn] = useState(false);
  const [outputId, setOutputId] = useState<string | null>(null);
  const [linked, setLinked] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [status, setStatus] = useState<{ text: string; tone: MeetingStatusTone }>({ text: 'Подключаемся…', tone: 'warn' });
  const connection = useRef<MeetingConnection | null>(null);
  const leaveTimer = useRef(0);
  const startTimer = useRef(0);
  const speakerState = useRef(speakerOn);
  speakerState.current = speakerOn;

  const setStream = useCallback((setter: typeof setAudio) => (participantId: string, stream: MediaStream | null) => {
    setter((previous) => {
      const next = { ...previous };
      if (stream) next[participantId] = stream;
      else delete next[participantId];
      return next;
    });
  }, []);

  useEffect(() => {
    window.clearTimeout(leaveTimer.current);
    const conn = new MeetingConnection({
      token,
      self: session.participant,
      participants: session.participants,
      iceServers: session.iceServers,
      ws: session.ws,
      callbacks: {
        onParticipants: setParticipants,
        onAudio: setStream(setAudio),
        onVideo: setStream(setVideo),
        onScreen: (participantId, on) => {
          setParticipants((previous) => previous.map((p) => (p.id === participantId ? { ...p, screenOn: on } : p)));
        },
        onStatus: (text, tone = 'ok') => setStatus({ text, tone }),
        onMic: (on) => { setMicOn(on); if (on) setMicIssue(''); },
        onMicError: setMicIssue,
        onScreenSelf: (stream, on) => { setScreenStream(stream); setScreenOn(on); },
        onEnded: (reason) => { showToast(reason, 'info'); onLeave(); },
      },
    });
    connection.current = conn;
    // StrictMode в dev монтирует эффект дважды. Не начинаем переговоры в
    // первом (сразу убитом) экземпляре — иначе собеседник получает два offer
    // подряд и рвёт соединение. Таймер 0 переживает только второй монтаж.
    startTimer.current = window.setTimeout(() => {
      void conn.start(withMic).finally(() => { if (connection.current === conn) setMicBusy(false); });
    }, 0);
    return () => {
      window.clearTimeout(startTimer.current);
      connection.current = null;
      conn.close(false);
      // StrictMode гасит эффект сразу после монтирования. Не выходим из
      // комнаты мгновенно: даём следующему монтированию переиспользовать
      // того же участника. При настоящем уходе таймер отправит leave.
      leaveTimer.current = window.setTimeout(() => conn.leave(), 450);
    };
  }, [token, session, withMic, onLeave, setStream]);

  // Устройства вывода и маршрут звука встречи (как в обычном звонке).
  useEffect(() => {
    void refreshAudioOutputs();
    const onDevices = () => { void refreshAudioOutputs(); };
    navigator.mediaDevices?.addEventListener?.('devicechange', onDevices);
    return () => {
      navigator.mediaDevices?.removeEventListener?.('devicechange', onDevices);
      resetAudioRoute();
    };
  }, []);

  // На iPhone setSinkId работает только внутри жеста: если аудио участников
  // появилось позже первого касания, донастраиваем ушной динамик при следующем.
  useEffect(() => {
    if (!isIOSDevice()) return undefined;
    const retry = () => {
      if (speakerOn || !canSelectSink()) return;
      const info = getAudioOutputsInfo();
      if (!info.outputs.length) return;
      const target = routeTargetForSpeaker(false, info);
      if (outputId !== target.outputId) setOutputId(target.outputId);
      void applySinkToAll(target.sinkId, true);
    };
    window.addEventListener('pointerdown', retry, true);
    window.addEventListener('keydown', retry, true);
    return () => {
      window.removeEventListener('pointerdown', retry, true);
      window.removeEventListener('keydown', retry, true);
    };
  }, [speakerOn, outputId]);

  useEffect(() => {
    const onUnload = () => {
      void meetingApi.leave(token, session.participant.id, session.participant.secret, true);
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [token, session.participant.id, session.participant.secret]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(meetingLink(token));
      setLinked(true);
      window.setTimeout(() => setLinked(false), 1800);
    } catch {
      showToast('Не удалось скопировать ссылку', 'error');
    }
  };

  const toggleMic = async () => {
    const conn = connection.current;
    if (!conn || micBusy) return;
    setMicBusy(true);
    setMicIssue('');
    try { await conn.setMic(!micOn); } finally { setMicBusy(false); }
  };

  const toggleScreen = async () => {
    const conn = connection.current;
    if (!conn || screenBusy) return;
    setScreenBusy(true);
    try {
      if (screenOn) await conn.stopScreen();
      else if (!await conn.startScreen() && connection.current === conn) showToast('Показ экрана не начался', 'info');
    } finally { setScreenBusy(false); }
  };

  const toggleSpeaker = async () => {
    const next = !speakerOn;
    speakerState.current = next;
    setSpeakerOn(next);
    if (!canSelectSink()) {
      if (!next) setOutputId(null);
      return;
    }
    const apply = (info: AudioOutputsInfo) => {
      if (speakerState.current !== next) return;
      const target = routeTargetForSpeaker(next, info);
      setOutputId(target.outputId);
      void applySinkToAll(target.sinkId, false);
    };
    const info = getAudioOutputsInfo();
    if (info.outputs.length) {
      const before = routeTargetForSpeaker(next, info).sinkId;
      apply(info);
      void refreshAudioOutputs().then((fresh) => {
        if (!fresh.outputs.length || speakerState.current !== next) return;
        const target = routeTargetForSpeaker(next, fresh);
        if (target.sinkId !== before) apply(fresh);
      });
    } else {
      void refreshAudioOutputs().then(apply);
    }
  };

  const leave = () => {
    connection.current?.leave();
    onLeave();
  };

  const meId = session.participant.id;
  const ordered = useMemo(() => {
    const list = [...participants];
    list.sort((a, b) => (a.id === meId ? -1 : b.id === meId ? 1 : a.name.localeCompare(b.name, 'ru')));
    return list;
  }, [participants, meId]);
  const forceVideoSink = speakerOn && !canSelectSink();

  return (
    <div className="mcall mcall-room">
      <header className="mcall-head">
        <img className="mcall-logo" src="/logo-shar-120.png" alt="Шар" width={34} height={34} />
        <div className="mcall-title">
          <b title={session.meeting.title}>{session.meeting.title}</b>
          <div className="mcall-meta">
            <span className="mcall-signal" data-tone={status.tone} role="status">{status.tone === 'error' ? 'Нет связи' : status.text}</span>
            <span>{participants.length} {plural(participants.length, ['участник', 'участника', 'участников'])}</span>
            <MeetingClock connected={status.tone === 'ok'} />
          </div>
        </div>
        <div className="mcall-head-actions">
          <button type="button" className="mcall-ghost" onClick={() => void copy()}
            title="Скопировать ссылку" aria-label={linked ? 'Ссылка скопирована' : 'Скопировать ссылку'} data-linked={linked || undefined}>
            {linked ? <Check size={16} /> : <Link2 size={16} />}
            <span>{linked ? 'Скопировано' : 'Ссылка'}</span>
          </button>
          {!session.participant.guest && (
            <button type="button" className="mcall-ghost" onClick={() => setInviteOpen(true)} aria-label="Пригласить" title="Пригласить" aria-haspopup="dialog">
              <UserPlus size={16} /><span>Пригласить</span>
            </button>
          )}
        </div>
      </header>

      {status.tone === 'error' && <div className="mcall-banner" role="alert">{status.text}</div>}
      {micIssue && <div className="mcall-banner" role="alert">{micIssue}</div>}

      <MeetingStage people={ordered} selfId={meId} micOn={micOn} screenOn={screenOn} video={video}
        screenStream={screenStream} connection={connection} dialogOpen={inviteOpen} />

      <footer className="mcall-controls" aria-label="Управление конференцией">
        <div className="mcall-dock">
          <button type="button" className="mcall-control" data-muted={!micOn || undefined} aria-pressed={micOn}
            disabled={micBusy} aria-busy={micBusy} onClick={() => void toggleMic()}
            aria-label={micOn ? 'Выключить микрофон' : 'Включить микрофон'} title={micOn ? 'Выключить микрофон' : 'Включить микрофон'}>
            {micOn ? <Mic size={21} /> : <MicOff size={21} />}
            <span>{micBusy ? 'Доступ…' : micOn ? 'Микрофон' : 'Микр. выкл.'}</span>
          </button>
          {canShare && (
            <button type="button" className="mcall-control" data-on={screenOn || undefined} aria-pressed={screenOn} disabled={screenBusy}
              aria-busy={screenBusy} onClick={() => void toggleScreen()}
              aria-label={screenOn ? 'Остановить показ экрана' : 'Показать экран'} title={screenOn ? 'Остановить показ экрана' : 'Показать экран'}>
              {screenOn ? <MonitorOff size={21} /> : <MonitorUp size={21} />}
              <span>{screenBusy ? 'Выбор…' : screenOn ? 'Остановить' : 'Экран'}</span>
            </button>
          )}
          <button type="button" className="mcall-control mcall-speaker" data-on={speakerOn || undefined}
            aria-pressed={speakerOn} onClick={() => void toggleSpeaker()}
            aria-label={speakerOn ? 'Выключить громкую связь' : 'Включить громкую связь'} title={speakerOn ? 'Выключить громкую связь' : 'Громкая связь'}>
            {speakerOn ? <Volume2 size={21} /> : <VolumeX size={21} />}
            <span>Динамик</span>
          </button>
          <span className="mcall-separator" aria-hidden="true" />
          <button type="button" className="mcall-control mcall-control-end" onClick={leave} aria-label="Выйти из звонка" title="Выйти">
            <PhoneOff size={21} /><span>Выйти</span>
          </button>
        </div>
      </footer>

      {Object.entries(audio).map(([participantId, stream]) => (
        <MeetingAudio key={participantId} stream={stream} outputId={outputId} forceVideo={forceVideoSink} />
      ))}

      {inviteOpen && (
        <MeetingInviteDialog
          token={token}
          title={session.meeting.title}
          meId={session.participant.userId || null}
          onClose={() => setInviteOpen(false)}
        />
      )}
    </div>
  );
}

function MeetingAudio({ stream, outputId, forceVideo }: { stream: MediaStream; outputId: string | null; forceVideo: boolean }) {
  const [element, setElement] = useState<HTMLMediaElement | null>(null);

  useEffect(() => {
    if (!element) return undefined;
    return registerAudioMedia(element);
  }, [element]);

  useEffect(() => {
    if (!element) return;
    void applySink(element, outputId || '', true);
  }, [element, outputId]);

  useEffect(() => {
    if (!element) return undefined;
    const playStream = withIOSPlaybackStream(stream);
    element.srcObject = playStream;
    element.muted = false;
    element.volume = 1;
    const start = () => { void element.play?.().catch(() => undefined); };
    start();
    nudgeIOSReceiverRoute();
    // Автоплей после асинхронного входа может быть заблокирован — включаем
    // звук после первого касания/клавиши, как в обычном звонке.
    const retry = () => start();
    window.addEventListener('pointerdown', retry, { once: true });
    window.addEventListener('keydown', retry, { once: true });
    return () => {
      window.removeEventListener('pointerdown', retry);
      window.removeEventListener('keydown', retry);
      try { element.pause(); } catch { /* ignore */ }
      if (element.srcObject === playStream) element.srcObject = null;
    };
  }, [element, stream]);

  if (forceVideo) return <video ref={(node) => setElement(node)} className="mcall-audio" autoPlay playsInline />;
  return <audio ref={(node) => setElement(node)} className="mcall-audio" autoPlay playsInline />;
}
