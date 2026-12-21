import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import {
  Check, Link2, Mic, MicOff, MonitorOff, MonitorUp, PhoneOff, UserPlus, Volume2, VolumeX, X,
} from 'lucide-react';
import { Avatar } from '@/shared/ui/Avatar';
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
    return () => { alive = false; document.title = 'Шар'; };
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
    if (!info || joining) return;
    if (!info.me && !name.trim()) {
      setError('Введите имя, чтобы войти');
      return;
    }
    // Жест нажатия ещё активен: готовим тихий трек для маршрута звука на iOS.
    primeIOSAudioCompanion();
    setJoining(true);
    setError('');
    try {
      const joined = await meetingApi.join(token, name.trim());
      setSession(joined);
    } catch (err) {
      setError(err instanceof MeetingError ? err.message : 'Не удалось войти в звонок');
    } finally {
      setJoining(false);
    }
  };

  if (loading) {
    return (
      <div className="mcall mcall-landing">
        <div className="mcall-card"><p className="mcall-hint">Открываем встречу…</p></div>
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
          <a className="mcall-primary" href="/">Открыть Шар</a>
        </div>
      </div>
    );
  }

  if (session) {
    return (
      <MeetingRoom
        token={token}
        session={session}
        onLeave={() => {
          setSession(null);
          void meetingApi.info(token).then(setInfo).catch(() => undefined);
        }}
      />
    );
  }

  const full = Boolean(info.maxParticipants && info.participantCount >= info.maxParticipants);
  return (
    <div className="mcall mcall-landing">
      <div className="mcall-card">
        <button type="button" className="mcall-close" onClick={exit} aria-label="Закрыть звонок и вернуться в Шар" title="Закрыть (Esc)"><X size={18} /></button>
        <div className="mcall-brand"><img src="/logo-shar-120.png" alt="" width={24} height={24} /><b>Шар · звонок</b></div>
        <h1>{info.title}</h1>
        <p className="mcall-hint">
          {info.creatorName ? `Вас приглашает ${info.creatorName}` : 'Встреча в Шаре'}
          {info.active ? ` · в звонке ${info.participantCount} ${plural(info.participantCount, ['участник', 'участника', 'участников'])}` : ' · вы будете первым'}
        </p>
        {info.me ? (
          <p className="mcall-me">Вы вошли как <b>{info.me.name}</b></p>
        ) : (
          <label className="mcall-field">
            <span>Ваше имя</span>
            <input
              value={name}
              onChange={(event) => { setName(event.target.value); setError(''); }}
              onKeyDown={(event) => { if (event.key === 'Enter') void join(); }}
              placeholder="Как вас представить"
              maxLength={60}
              autoFocus
            />
          </label>
        )}
        {error && <p className="mcall-error" role="alert">{error}</p>}
        <div className="mcall-landing-actions">
          <button type="button" className="mcall-primary" disabled={joining || full || (!info.me && !name.trim())} onClick={() => void join()}>
            {full ? 'В комнате нет мест' : joining ? 'Входим…' : 'Войти в звонок'}
          </button>
          <button type="button" className="mcall-ghost" onClick={() => void copy()}>
            {linked ? <Check size={16} /> : <Link2 size={16} />}
            {linked ? 'Ссылка скопирована' : 'Скопировать ссылку'}
          </button>
        </div>
        <p className="mcall-note">Ссылку может открыть любой человек — аккаунт в Шаре не нужен.</p>
        <button type="button" className="mcall-back" onClick={exit}>Вернуться в Шар</button>
      </div>
    </div>
  );
}

function MeetingRoom({ token, session, onLeave }: { token: string; session: MeetingJoin; onLeave: () => void }) {
  const [participants, setParticipants] = useState<MeetingParticipant[]>(() => {
    const map = new Map<string, MeetingParticipant>();
    for (const participant of session.participants) map.set(participant.id, participant);
    map.set(session.participant.id, session.participant);
    return Array.from(map.values());
  });
  const [audio, setAudio] = useState<Record<string, MediaStream>>({});
  const [video, setVideo] = useState<Record<string, MediaStream>>({});
  const [micOn, setMicOn] = useState(false);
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
        onMic: setMicOn,
        onScreenSelf: (stream, on) => { setScreenStream(stream); setScreenOn(on); },
        onEnded: (reason) => { showToast(reason, 'info'); onLeave(); },
      },
    });
    connection.current = conn;
    // StrictMode в dev монтирует эффект дважды. Не начинаем переговоры в
    // первом (сразу убитом) экземпляре — иначе собеседник получает два offer
    // подряд и рвёт соединение. Таймер 0 переживает только второй монтаж.
    startTimer.current = window.setTimeout(() => { void conn.start(); }, 0);
    return () => {
      window.clearTimeout(startTimer.current);
      connection.current = null;
      conn.close(false);
      // StrictMode гасит эффект сразу после монтирования. Не выходим из
      // комнаты мгновенно: даём следующему монтированию переиспользовать
      // того же участника. При настоящем уходе таймер отправит leave.
      leaveTimer.current = window.setTimeout(() => conn.leave(), 450);
    };
  }, [token, session, onLeave, setStream]);

  useEffect(() => () => {
    window.clearTimeout(leaveTimer.current);
    window.clearTimeout(startTimer.current);
  }, []);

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

  const toggleMic = () => { void connection.current?.setMic(!micOn); };

  const toggleScreen = async () => {
    const conn = connection.current;
    if (!conn) return;
    if (screenOn) {
      await conn.stopScreen();
      return;
    }
    const ok = await conn.startScreen();
    if (!ok) showToast('Не удалось показать экран', 'error');
  };

  const toggleSpeaker = async () => {
    const next = !speakerOn;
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
        <div className="mcall-brand"><img src="/logo-shar-120.png" alt="" width={24} height={24} /><b>Шар · звонок</b></div>
        <div className="mcall-title">
          <b>{session.meeting.title}</b>
          <span>{participants.length} {plural(participants.length, ['участник', 'участника', 'участников'])} · {status.text}</span>
        </div>
        <div className="mcall-head-actions">
          <button type="button" className="mcall-ghost" onClick={() => void copy()}>
            {linked ? <Check size={16} /> : <Link2 size={16} />}
            <span>{linked ? 'Скопировано' : 'Ссылка'}</span>
          </button>
          {!session.participant.guest && (
            <button type="button" className="mcall-ghost" onClick={() => setInviteOpen(true)} aria-haspopup="dialog">
              <UserPlus size={16} />
              <span>Пригласить</span>
            </button>
          )}
          <button type="button" className="mcall-ghost mcall-leave" onClick={leave}>
            <PhoneOff size={16} /><span>Выйти</span>
          </button>
        </div>
      </header>

      {status.tone === 'error' && <div className="mcall-banner" role="alert">{status.text}</div>}

      <main className="mcall-stage" data-count={Math.min(ordered.length, 6)}>
        {ordered.map((participant) => (
          <MeetingTile
            key={participant.id}
            participant={participant}
            self={participant.id === meId}
            screen={participant.id === meId ? screenOn : Boolean(participant.screenOn)}
            video={participant.id === meId ? screenStream : video[participant.id] || null}
          />
        ))}
      </main>

      <footer className="mcall-controls" aria-label="Управление звонком">
        <button type="button" className="mcall-control" data-on={micOn || undefined} onClick={toggleMic}
          aria-label={micOn ? 'Выключить микрофон' : 'Включить микрофон'} title={micOn ? 'Выключить микрофон' : 'Включить микрофон'}>
          {micOn ? <Mic size={21} /> : <MicOff size={21} />}
        </button>
        <button type="button" className="mcall-control" data-on={screenOn || undefined} onClick={() => void toggleScreen()}
          aria-label={screenOn ? 'Остановить показ экрана' : 'Показать экран'} title={screenOn ? 'Остановить показ экрана' : 'Показать экран'}>
          {screenOn ? <MonitorOff size={21} /> : <MonitorUp size={21} />}
        </button>
        <button type="button" className="mcall-control mcall-speaker" data-on={speakerOn || undefined} onClick={() => void toggleSpeaker()}
          aria-label={speakerOn ? 'Выключить громкую связь' : 'Включить громкую связь'} title={speakerOn ? 'Выключить громкую связь' : 'Громкая связь'}>
          {speakerOn ? <Volume2 size={21} /> : <VolumeX size={21} />}
        </button>
        <button type="button" className="mcall-control mcall-control-end" onClick={leave} aria-label="Выйти из звонка" title="Выйти">
          <PhoneOff size={22} />
        </button>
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

function MeetingTile({ participant, self, screen, video }: {
  participant: MeetingParticipant;
  self: boolean;
  screen: boolean;
  video: MediaStream | null;
}) {
  const ref = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element || !video) return undefined;
    element.srcObject = video;
    void element.play?.().catch(() => undefined);
    return () => {
      if (element.srcObject === video) element.srcObject = null;
    };
  }, [video, screen]);

  return (
    <div className="mcall-tile" data-self={self || undefined} data-screen={(screen && video) || undefined}>
      {screen && video ? (
        <video ref={ref} autoPlay playsInline muted />
      ) : (
        <div className="mcall-person">
          <Avatar name={participant.name} seed={participant.id} person size={self ? 74 : 58} />
          <b>{participant.name}{self ? ' · вы' : ''}</b>
          <span>{participant.guest ? 'гость' : 'участник'}</span>
        </div>
      )}
      {screen && (
        <span className="mcall-tile-label">
          {self ? 'Ваш экран' : video ? `${participant.name} показывает экран` : 'Экран подключается…'}
        </span>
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
