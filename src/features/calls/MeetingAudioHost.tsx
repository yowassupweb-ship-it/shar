import { useEffect, useState } from 'react';
import { useMeetingStore } from './meetingStore';
import { applySink, canSelectSink, nudgeIOSReceiverRoute, registerAudioMedia, withIOSPlaybackStream } from './audioRoute';

/**
 * Звук участников встречи. Компонент живёт на уровне комнаты/слоя звонка, а не
 * отдельной плитки, поэтому звук не пропадает, когда звонок свёрнут в полоску
 * и пользователь вернулся в чат.
 */
export default function MeetingAudioHost() {
  const audio = useMeetingStore((s) => s.audio);
  const outputId = useMeetingStore((s) => s.outputId);
  const speakerOn = useMeetingStore((s) => s.speakerOn);
  const forceVideoSink = speakerOn && !canSelectSink();
  return (
    <>
      {Object.entries(audio).map(([participantId, stream]) => (
        <MeetingAudio key={participantId} stream={stream} outputId={outputId} forceVideo={forceVideoSink} />
      ))}
    </>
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
