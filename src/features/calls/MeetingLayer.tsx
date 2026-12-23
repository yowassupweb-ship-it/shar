import { useEffect, useRef, useState } from 'react';
import { ChevronUp, MessageSquare, Mic, MicOff, PhoneOff } from 'lucide-react';
import { Avatar } from '@/shared/ui/Avatar';
import { plural } from '@/shared/ui/format';
import { meetingDesktop, type DesktopMeetingMiniState } from './desktop';
import { useMeetingStore } from './meetingStore';
import MeetingAudioHost from './MeetingAudioHost';
import { MeetingMiniBar, MeetingRoomView } from './MeetingRoomView';
import { useMiniDrag } from './useMiniDrag';
import { useWakeLock } from './useWakeLock';
import './meeting.css';

function formatClock(seconds: number): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${seconds >= 3600 ? `${Math.floor(seconds / 3600)}:` : ''}${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

/**
 * Свёрнутый звонок в главном окне Shar OS: само окно встречи скрыто и шлёт
 * сюда состояние, а полоска возвращает его по клику или шлёт команды обратно.
 */
function NativeMeetingMiniBar({ mini }: { mini: DesktopMeetingMiniState }) {
  const bridge = meetingDesktop();
  const [now, setNow] = useState(() => Date.now());
  const miniDrag = useMiniDrag<HTMLDivElement>();
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const elapsed = mini.startedAt ? Math.max(0, Math.floor((now - mini.startedAt) / 1000)) : 0;
  const count = mini.participants ?? 1;
  const statusText = mini.statusTone === 'error' ? 'Нет связи' : (mini.statusText || 'В звонке');
  const subtitle = `${statusText} · ${count} ${plural(count, ['участник', 'участника', 'участников'])} · ${formatClock(elapsed)}${mini.micOn ? '' : ' · без микрофона'}`;
  const unread = mini.chatUnread || 0;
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
      <button type="button" className="mcall-mini-main" onClick={() => bridge?.restore?.()} aria-label="Развернуть звонок" title="Развернуть звонок">
        <Avatar name={mini.title || 'Звонок'} seed={mini.token || 'meeting'} size={30} />
        <span className="mcall-mini-text">
          <b>{mini.title || 'Звонок'}</b>
          <span>{subtitle}</span>
        </span>
        <ChevronUp size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="mcall-mini-btn"
        data-muted={!mini.micOn || undefined}
        aria-pressed={Boolean(mini.micOn)}
        disabled={Boolean(mini.micBusy)}
        onClick={() => bridge?.miniAction?.('toggleMic')}
        aria-label={mini.micOn ? 'Выключить микрофон' : 'Включить микрофон'}
        title={mini.micOn ? 'Выключить микрофон' : 'Включить микрофон'}
      >
        {mini.micOn ? <Mic size={16} /> : <MicOff size={16} />}
      </button>
      <button
        type="button"
        className="mcall-mini-btn"
        onClick={() => bridge?.miniAction?.('chat')}
        aria-label={unread ? `Открыть чат встречи, непрочитанных: ${unread}` : 'Открыть чат встречи'}
        title="Чат встречи"
      >
        <MessageSquare size={16} />
        {unread > 0 && <i className="mcall-unread">{unread > 99 ? '99+' : unread}</i>}
      </button>
      <button type="button" className="mcall-mini-btn mcall-mini-end" onClick={() => bridge?.miniAction?.('leave')} aria-label="Завершить звонок" title="Завершить звонок">
        <PhoneOff size={16} />
      </button>
    </div>
  );
}

/**
 * Слой конференции в главном окне: в браузере — активный звонок можно свернуть
 * в полоску и продолжить работу (соединение в meetingStore). В Shar OS сама
 * встреча живёт в отдельном окне и сворачивается в эту же полоску через IPC.
 */
export default function MeetingLayer() {
  const session = useMeetingStore((s) => s.session);
  const minimized = useMeetingStore((s) => s.minimized);
  const [nativeMini, setNativeMini] = useState<DesktopMeetingMiniState | null>(null);
  const latest = useRef<DesktopMeetingMiniState | null>(null);
  useWakeLock(Boolean(session));

  useEffect(() => {
    const bridge = meetingDesktop();
    if (!bridge) return undefined;
    let alive = true;
    const offMin = bridge.onMinimized?.((state) => {
      if (!alive) return;
      if (state) latest.current = state;
      setNativeMini(state || latest.current || { token: '', title: 'Звонок' });
    });
    const offState = bridge.onState?.((state) => {
      if (!alive || !state) return;
      latest.current = state;
      setNativeMini((cur) => (cur ? { ...cur, ...state } : cur));
    });
    const offRestored = bridge.onRestored?.(() => { if (alive) setNativeMini(null); });
    const offClosed = bridge.onClosed?.(() => {
      if (!alive) return;
      latest.current = null;
      setNativeMini(null);
    });
    // Главное окно перезагрузили, пока звонок свёрнут в Шар, — вернуть полоску.
    void bridge.miniState?.().then((res) => {
      if (!alive || !res?.minimized) return;
      if (res.state) latest.current = res.state;
      setNativeMini(res.state || latest.current || { token: '', title: 'Звонок' });
    }).catch(() => undefined);
    return () => {
      alive = false;
      if (typeof offMin === 'function') offMin();
      if (typeof offState === 'function') offState();
      if (typeof offRestored === 'function') offRestored();
      if (typeof offClosed === 'function') offClosed();
    };
  }, []);

  if (!session && !nativeMini) return null;
  return (
    <div className="mcall-layer">
      {session && <MeetingAudioHost />}
      {session ? (
        minimized
          ? <MeetingMiniBar />
          : <MeetingRoomView overlay onMinimize={() => useMeetingStore.getState().toggleMinimized(true)} />
      ) : nativeMini ? (
        <NativeMeetingMiniBar mini={nativeMini} />
      ) : null}
    </div>
  );
}
