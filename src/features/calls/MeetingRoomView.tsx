import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check, ChevronUp, Link2, MessageSquare, Mic, MicOff, Minus, MonitorOff, MonitorUp, PhoneOff, Send, UserPlus,
  Volume2, VolumeX, X,
} from 'lucide-react';
import { Avatar } from '@/shared/ui/Avatar';
import { plural } from '@/shared/ui/format';
import { showToast } from '@/shared/ui/Toast';
import { MeetingClock, MeetingStage } from './MeetingStage';
import { meetingLink } from './meetingApi';
import MeetingInviteDialog from './MeetingInviteDialog';
import { meetingElapsedSeconds, meetingSpeakerLevels, useMeetingStore } from './meetingStore';
import { useMiniDrag } from './useMiniDrag';
import './meeting.css';

function formatClock(seconds: number): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${seconds >= 3600 ? `${Math.floor(seconds / 3600)}:` : ''}${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

/**
 * Комната встречи (конференции). Состояние соединения и медиа живёт в meetingStore,
 * поэтому при сворачивании звонка и переходе в чат разговор не обрывается.
 */
export function MeetingRoomView({ onMinimize, overlay = false, minimizeTitle, windowChrome = false, onHeaderDoubleClick }: {
  onMinimize?: () => void;
  overlay?: boolean;
  minimizeTitle?: string;
  /** Окно Shar OS без системной рамки: шапка комнаты — область перетаскивания окна. */
  windowChrome?: boolean;
  onHeaderDoubleClick?: () => void;
}) {
  const session = useMeetingStore((s) => s.session);
  const participants = useMeetingStore((s) => s.participants);
  const video = useMeetingStore((s) => s.video);
  const messages = useMeetingStore((s) => s.messages);
  const chatOpen = useMeetingStore((s) => s.chatOpen);
  const chatUnread = useMeetingStore((s) => s.chatUnread);
  const micOn = useMeetingStore((s) => s.micOn);
  const micBusy = useMeetingStore((s) => s.micBusy);
  const micIssue = useMeetingStore((s) => s.micIssue);
  const screenOn = useMeetingStore((s) => s.screenOn);
  const screenBusy = useMeetingStore((s) => s.screenBusy);
  const screenStream = useMeetingStore((s) => s.screenStream);
  const speakerOn = useMeetingStore((s) => s.speakerOn);
  const status = useMeetingStore((s) => s.status);
  const toggleMic = useMeetingStore((s) => s.toggleMic);
  const toggleScreen = useMeetingStore((s) => s.toggleScreen);
  const toggleSpeaker = useMeetingStore((s) => s.toggleSpeaker);
  const sendMessage = useMeetingStore((s) => s.sendMessage);
  const setChatOpen = useMeetingStore((s) => s.setChatOpen);
  const leaveMeeting = useMeetingStore((s) => s.leaveMeeting);

  const token = session?.meeting.token || '';
  const meId = session?.participant.id || '';
  const [linked, setLinked] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const chatListRef = useRef<HTMLDivElement>(null);
  const canShare = typeof navigator.mediaDevices?.getDisplayMedia === 'function';

  useEffect(() => {
    if (!chatOpen || !chatListRef.current) return;
    chatListRef.current.scrollTop = chatListRef.current.scrollHeight;
  }, [chatOpen, messages]);

  const copy = useCallback(async () => {
    if (!token) return;
    try {
      await navigator.clipboard.writeText(meetingLink(token));
      setLinked(true);
      window.setTimeout(() => setLinked(false), 1800);
    } catch {
      showToast('Не удалось скопировать ссылку', 'error');
    }
  }, [token]);

  const ordered = useMemo(() => {
    const list = [...participants];
    list.sort((a, b) => (a.id === meId ? -1 : b.id === meId ? 1 : a.name.localeCompare(b.name, 'ru')));
    return list;
  }, [participants, meId]);

  const submitChat = async (event?: React.FormEvent) => {
    event?.preventDefault();
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      await sendMessage(text);
      setDraft('');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Не удалось отправить сообщение', 'error');
    } finally {
      setSending(false);
    }
  };

  if (!session) return null;
  const meIdSafe = session.participant.id;

  return (
    <div className={`mcall mcall-room${overlay ? ' mcall-room--overlay' : ''}${windowChrome ? ' mcall-room--window' : ''}`} data-chat={chatOpen || undefined}>
      <header
        className="mcall-head"
        onDoubleClick={(e) => {
          if (!onHeaderDoubleClick) return;
          if ((e.target as Element | null)?.closest('button, a, input')) return;
          onHeaderDoubleClick();
        }}
      >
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
          {onMinimize && (
            <button type="button" className="mcall-ghost mcall-head-link mcall-head-minimize" onClick={onMinimize}
              aria-label={minimizeTitle || 'Свернуть в Шар'} title={minimizeTitle || 'Свернуть в Шар'}>
              <Minus size={16} className="mcall-head-minimize-glyph" aria-hidden="true" />
              <span>Свернуть в Шар</span>
            </button>
          )}
          <button type="button" className="mcall-ghost mcall-head-link" onClick={() => void copy()}
            title="Скопировать ссылку" aria-label={linked ? 'Ссылка скопирована' : 'Скопировать ссылку'} data-linked={linked || undefined}>
            {linked ? <Check size={16} /> : <Link2 size={16} />}
            <span>{linked ? 'Скопировано' : 'Ссылка'}</span>
          </button>
          {!session.participant.guest && (
            <button type="button" className="mcall-ghost mcall-head-invite" onClick={() => setInviteOpen(true)} aria-label="Пригласить" title="Пригласить" aria-haspopup="dialog">
              <UserPlus size={16} /><span>Пригласить</span>
            </button>
          )}
        </div>
      </header>

      {status.tone === 'error' && <div className="mcall-banner" role="alert">{status.text}</div>}
      {micIssue && <div className="mcall-banner" role="alert">{micIssue}</div>}

      <MeetingStage people={ordered} selfId={meIdSafe} micOn={micOn} screenOn={screenOn} video={video}
        screenStream={screenStream} speakerLevels={meetingSpeakerLevels} dialogOpen={inviteOpen} />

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
          <button type="button" className="mcall-control mcall-chat-btn" data-on={chatOpen || undefined} aria-pressed={chatOpen}
            onClick={() => setChatOpen(!chatOpen)}
            aria-label={chatOpen ? 'Скрыть чат встречи' : 'Открыть чат встречи'} title={chatOpen ? 'Скрыть чат' : 'Чат встречи'}>
            <MessageSquare size={21} />
            <span>Чат</span>
            {chatUnread > 0 && <i className="mcall-unread" aria-label={`Непрочитанных сообщений: ${chatUnread}`}>{chatUnread > 99 ? '99+' : chatUnread}</i>}
          </button>
          <button type="button" className="mcall-control mcall-speaker" data-on={speakerOn || undefined}
            aria-pressed={speakerOn} onClick={() => void toggleSpeaker()}
            aria-label={speakerOn ? 'Выключить громкую связь' : 'Включить громкую связь'} title={speakerOn ? 'Выключить громкую связь' : 'Громкая связь'}>
            {speakerOn ? <Volume2 size={21} /> : <VolumeX size={21} />}
            <span>Динамик</span>
          </button>
          <span className="mcall-separator" aria-hidden="true" />
          <button type="button" className="mcall-control mcall-control-end" onClick={leaveMeeting} aria-label="Выйти из звонка" title="Выйти">
            <PhoneOff size={21} /><span>Выйти</span>
          </button>
        </div>
      </footer>

      {chatOpen && (
        <aside className="mcall-chat" aria-label="Чат встречи">
          <header className="mcall-chat-head">
            <b><MessageSquare size={15} aria-hidden="true" /> Чат встречи</b>
            <button type="button" className="mcall-chat-x" onClick={() => setChatOpen(false)} aria-label="Закрыть чат" title="Закрыть чат"><X size={16} /></button>
          </header>
          <div className="mcall-chat-list" ref={chatListRef} role="log" aria-live="polite">
            {!messages.length && (
              <p className="mcall-chat-empty">Сообщений пока нет. Напишите первым — увидят все участники звонка.</p>
            )}
            {messages.map((m) => {
              const self = m.participantId === meIdSafe;
              const time = new Date(m.createdAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
              return (
                <div key={m.id} className="mcall-chat-msg" data-self={self || undefined}>
                  <div className="mcall-chat-meta">
                    <b>{self ? 'Вы' : m.name}{m.guest ? ' · гость' : ''}</b>
                    <time dateTime={new Date(m.createdAt).toISOString()}>{time}</time>
                  </div>
                  <p>{m.text}</p>
                </div>
              );
            })}
          </div>
          <form className="mcall-chat-form" onSubmit={(e) => void submitChat(e)}>
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Сообщение для всех…"
              maxLength={2000}
              autoComplete="off"
              aria-label="Сообщение в чат встречи"
            />
            <button type="submit" className="mcall-chat-send" disabled={!draft.trim() || sending} aria-label="Отправить сообщение" title="Отправить">
              <Send size={17} />
            </button>
          </form>
        </aside>
      )}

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

/** Свёрнутый звонок: полоска поверх раздела, не мешает читать чат и задачи. */
export function MeetingMiniBar() {
  const session = useMeetingStore((s) => s.session);
  const status = useMeetingStore((s) => s.status);
  const participants = useMeetingStore((s) => s.participants);
  const micOn = useMeetingStore((s) => s.micOn);
  const chatUnread = useMeetingStore((s) => s.chatUnread);
  const startedAt = useMeetingStore((s) => s.startedAt);
  const toggleMinimized = useMeetingStore((s) => s.toggleMinimized);
  const toggleMic = useMeetingStore((s) => s.toggleMic);
  const setChatOpen = useMeetingStore((s) => s.setChatOpen);
  const leaveMeeting = useMeetingStore((s) => s.leaveMeeting);
  const [now, setNow] = useState(() => Date.now());
  const miniDrag = useMiniDrag<HTMLDivElement>();

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  if (!session) return null;
  const elapsed = startedAt ? Math.max(0, Math.floor((now - startedAt) / 1000)) : meetingElapsedSeconds(startedAt);
  const subtitle = `${status.tone === 'error' ? 'Нет связи' : status.text} · ${participants.length} ${plural(participants.length, ['участник', 'участника', 'участников'])} · ${formatClock(elapsed)}${micOn ? '' : ' · без микрофона'}`;

  return (
    <div
      ref={miniDrag.ref}
      className="mcall-mini"
      data-dragged={miniDrag.pos ? 'true' : undefined}
      data-dragging={miniDrag.dragging || undefined}
      style={miniDrag.pos ? { left: miniDrag.pos.x, top: miniDrag.pos.y } : undefined}
      {...miniDrag.handlers}
      role="region"
      aria-label="Свёрнутый звонок"
    >
      <button type="button" className="mcall-mini-main" onClick={() => toggleMinimized(false)} aria-label="Развернуть звонок" title="Развернуть звонок">
        <Avatar name={session.participant.name} seed={session.participant.id} person size={30} />
        <span className="mcall-mini-text">
          <b>{session.meeting.title}</b>
          <span>{subtitle}</span>
        </span>
        <ChevronUp size={16} aria-hidden="true" />
      </button>
      <button type="button" className="mcall-mini-btn" data-muted={!micOn || undefined} aria-pressed={micOn}
        onClick={() => void toggleMic()} aria-label={micOn ? 'Выключить микрофон' : 'Включить микрофон'} title={micOn ? 'Выключить микрофон' : 'Включить микрофон'}>
        {micOn ? <Mic size={16} /> : <MicOff size={16} />}
      </button>
      <button type="button" className="mcall-mini-btn" onClick={() => { toggleMinimized(false); setChatOpen(true); }}
        aria-label={chatUnread ? `Открыть чат встречи, непрочитанных: ${chatUnread}` : 'Открыть чат встречи'} title="Чат встречи">
        <MessageSquare size={16} />
        {chatUnread > 0 && <i className="mcall-unread">{chatUnread > 99 ? '99+' : chatUnread}</i>}
      </button>
      <button type="button" className="mcall-mini-btn mcall-mini-end" onClick={leaveMeeting} aria-label="Завершить звонок" title="Завершить звонок">
        <PhoneOff size={16} />
      </button>
    </div>
  );
}
