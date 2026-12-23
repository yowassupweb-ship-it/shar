import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { Check, Link2, Mic, MicOff, X } from 'lucide-react';
import { Avatar } from '@/shared/ui/Avatar';
import { plural } from '@/shared/ui/format';
import { showToast } from '@/shared/ui/Toast';
import { meetingDesktop } from './desktop';
import { meetingApi, meetingLink, MeetingError, type MeetingInfo } from './meetingApi';
import MeetingAudioHost from './MeetingAudioHost';
import { MeetingRoomView } from './MeetingRoomView';
import { useMeetingStore } from './meetingStore';
import { useWakeLock } from './useWakeLock';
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
  const [search] = useSearchParams();
  // Окно конференции Shar OS грузит эту же страницу с ?window=1: вход выполняется
  // сразу, а выход/завершение встречи закрывают окно, а не показывают лендинг.
  const windowMode = search.get('window') === '1';
  const navigate = useNavigate();
  const [info, setInfo] = useState<MeetingInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [joining, setJoining] = useState(false);
  const [linked, setLinked] = useState(false);
  const [withMic, setWithMic] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const joinRequest = useRef<symbol | null>(null);
  const wasInMeeting = useRef(false);
  const autoTried = useRef(false);
  const session = useMeetingStore((s) => (s.session && s.session.meeting.token === token ? s.session : null));
  const status = useMeetingStore((s) => s.status);
  const participants = useMeetingStore((s) => s.participants);
  const micOn = useMeetingStore((s) => s.micOn);
  const micBusy = useMeetingStore((s) => s.micBusy);
  const chatUnread = useMeetingStore((s) => s.chatUnread);
  const startedAt = useMeetingStore((s) => s.startedAt);
  useWakeLock(Boolean(session));
  const full = !!info?.maxParticipants && info.participantCount >= info.maxParticipants;

  // Окно встречи отдаёт своё состояние мини-полоске в главном окне Шара:
  // звонок сворачивается не в панель задач, а в сам Шар.
  useEffect(() => {
    if (!windowMode) return;
    const bridge = meetingDesktop();
    if (!bridge?.publishState) return;
    if (!session) { bridge.publishState(null); return; }
    bridge.publishState({
      token: session.meeting.token,
      title: session.meeting.title,
      statusText: status.text,
      statusTone: status.tone,
      participants: participants.length,
      micOn,
      micBusy,
      chatUnread,
      startedAt,
    });
  }, [windowMode, session, status.text, status.tone, participants.length, micOn, micBusy, chatUnread, startedAt]);

  // Команды из свёрнутой полоски в Шаре: микрофон, чат, выход.
  useEffect(() => {
    if (!windowMode) return undefined;
    const bridge = meetingDesktop();
    if (!bridge?.onCommand) return undefined;
    return bridge.onCommand((action) => {
      const st = useMeetingStore.getState();
      if (action === 'toggleMic') void st.toggleMic();
      else if (action === 'chat') st.setChatOpen(true);
      else if (action === 'leave') st.leaveMeeting();
    });
  }, [windowMode]);

  const closeWindow = useCallback(() => {
    const desk = meetingDesktop();
    if (desk) desk.close();
    else window.close();
  }, []);

  // Выход из звонка — не только из комнаты, но и со страницы встречи: в приложении у неё нет адресной строки
  // и браузерной кнопки «назад», поэтому без явной кнопки со страницы было не выбраться.
  // В отдельном окне встречи «закрыть» — это закрыть окно.
  const exit = useCallback(() => {
    if (windowMode) { closeWindow(); return; }
    navigate('/');
  }, [navigate, windowMode, closeWindow]);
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

  // Вышли из комнаты (кнопка «Выйти» или встреча завершилась) — обновляем карточку входа,
  // а отдельное окно встречи закрываем.
  useEffect(() => {
    if (session) {
      wasInMeeting.current = true;
      return;
    }
    if (!wasInMeeting.current) return;
    wasInMeeting.current = false;
    if (windowMode) { closeWindow(); return; }
    meetingApi.info(token).then(setInfo).catch(() => undefined);
  }, [session, token, windowMode, closeWindow]);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(meetingLink(token));
      setLinked(true);
      window.setTimeout(() => setLinked(false), 1800);
    } catch {
      showToast('Не удалось скопировать ссылку', 'error');
    }
  }, [token]);

  const join = useCallback(async () => {
    if (!info || joining || full || joinRequest.current) return;
    if (!info.me && !name.trim()) {
      setError('Введите имя, чтобы войти');
      return;
    }
    // Жест нажатия ещё активен: готовим тихий трек для маршрута звука на iOS.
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
      await useMeetingStore.getState().startMeeting(joined, withMic);
    } catch (err) {
      setError(err instanceof MeetingError ? err.message : 'Не удалось войти в звонок');
    } finally {
      if (joinRequest.current === request) {
        joinRequest.current = null;
        setJoining(false);
      }
    }
  }, [info, joining, full, token, name, withMic]);

  // Окно встречи: сотрудник уже вошёл в Шар — подключаемся сразу, без карточки входа.
  useEffect(() => {
    if (!windowMode || autoTried.current) return;
    if (loading || !info || session || joining || full) return;
    if (!info.me) return;
    autoTried.current = true;
    void join();
  }, [windowMode, loading, info, session, joining, full, join]);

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
            {windowMode
              ? <button className="mcall-ghost" type="button" onClick={exit}>Закрыть окно</button>
              : <a className="mcall-ghost" href="/">Открыть Шар</a>}
          </div>
        </div>
      </div>
    );
  }

  if (session) {
    return (
      <>
        <MeetingAudioHost />
        <MeetingRoomView
          minimizeTitle={windowMode ? 'Свернуть в Шар' : undefined}
          windowChrome={windowMode}
          onHeaderDoubleClick={windowMode ? () => meetingDesktop()?.toggleMaximize?.() : undefined}
          onMinimize={windowMode ? () => {
            const desk = meetingDesktop();
            if (desk) desk.minimize();
            else window.close();
          } : info.me ? () => {
            useMeetingStore.getState().toggleMinimized(true);
            navigate('/chats');
          } : undefined}
        />
      </>
    );
  }

  // Окно встречи: пока идёт автовход, не мигаем карточкой входа.
  if (windowMode && info.me && !full && !error) {
    return (
      <div className="mcall mcall-landing">
        <div className="mcall-card mcall-wait" role="status" aria-busy="true">
          <img src="/logo-shar-120.png" alt="" width={32} height={32} />
          <p className="mcall-hint">Подключаемся к встрече…</p>
        </div>
      </div>
    );
  }

  return (
    <div className="mcall mcall-landing">
      <div className="mcall-card">
        <button type="button" className="mcall-close" onClick={exit} aria-label={windowMode ? 'Закрыть окно звонка' : 'Закрыть звонок и вернуться в Шар'} title="Закрыть (Esc)"><X size={18} /></button>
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
        <button type="button" className="mcall-back" onClick={exit}>{windowMode ? 'Закрыть окно' : 'Вернуться в Шар'}</button>
      </div>
    </div>
  );
}
