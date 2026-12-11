import { useEffect, useRef } from 'react';
import { createCallPulse, type PulseMode } from './pulse';

/**
 * Canvas-волны вокруг аватарки: гудки во время вызова и «дыхание» голосом,
 * когда собеседник говорит. Сам рендер — в pulse.ts (тот же, что в демо).
 */
export default function CallPulse({ mode, stream }: { mode: PulseMode; stream?: MediaStream | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const pulse = useRef<ReturnType<typeof createCallPulse> | null>(null);
  // Начальный режим нужен только при создании; дальше его меняет setMode ниже.
  const initialMode = useRef(mode);

  useEffect(() => {
    if (!ref.current) return undefined;
    const made = createCallPulse(ref.current, { mode: initialMode.current });
    pulse.current = made;
    return () => {
      made.destroy();
      pulse.current = null;
    };
  }, []);

  useEffect(() => { pulse.current?.setMode(mode); }, [mode]);

  useEffect(() => {
    const made = pulse.current;
    if (!made) return undefined;
    // Слушаем собеседника, а не свой микрофон: своё эхо в аватарке не нужно.
    if (stream && mode === 'speaking') void made.attachStream(stream);
    else made.detachStream();
    return () => { made.detachStream(); };
  }, [stream, mode]);

  return <canvas ref={ref} className="shcall-pulse" />;
}
