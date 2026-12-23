import { useMeetingStore } from './meetingStore';
import MeetingAudioHost from './MeetingAudioHost';
import { MeetingMiniBar, MeetingRoomView } from './MeetingRoomView';
import { useWakeLock } from './useWakeLock';
import './meeting.css';

/**
 * Слой конференции внутри приложения: активный звонок можно свернуть в полоску
 * и вернуться в чат/задачи, разговор при этом продолжается (соединение в meetingStore).
 */
export default function MeetingLayer() {
  const session = useMeetingStore((s) => s.session);
  const minimized = useMeetingStore((s) => s.minimized);
  useWakeLock(Boolean(session));

  if (!session) return null;
  return (
    <div className="mcall-layer">
      <MeetingAudioHost />
      {minimized
        ? <MeetingMiniBar />
        : <MeetingRoomView overlay onMinimize={() => useMeetingStore.getState().toggleMinimized(true)} />}
    </div>
  );
}
