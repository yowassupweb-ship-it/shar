/**
 * Звук звонка: гудки у звонящего, трель у принимающего и короткий «дзынь»
 * после соединения.
 *
 * Синтез на Web Audio, без файлов: звонок должен звучать и в вебе, и в Shar OS,
 * а лишние ассеты в бандле не нужны. Контекст создаём лениво и переиспользуем.
 */

type RingKind = 'incoming' | 'outgoing';

let ctx: AudioContext | null = null;
let ringTimer: number | null = null;
let unlockBound = false;
const ringing = new Set<OscillatorNode>();

function audio(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext
    || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!ctx) ctx = new Ctor();
  return ctx;
}

/** Некоторые движки стартуют контекст только после жеста — ждём первый. */
function unlock(context: AudioContext) {
  if (unlockBound) return;
  unlockBound = true;
  const resume = () => {
    if (context.state === 'suspended') void context.resume().catch(() => undefined);
    window.removeEventListener('pointerdown', resume);
    window.removeEventListener('keydown', resume);
  };
  window.addEventListener('pointerdown', resume);
  window.addEventListener('keydown', resume);
}

function beep(context: AudioContext, frequency: number, at: number, duration: number, volume: number) {
  const osc = context.createOscillator();
  const gain = context.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(frequency, at);
  // Мягкие края: резкий старт синуса щёлкает в динамиках.
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(volume, at + 0.02);
  gain.gain.setValueAtTime(volume, at + Math.max(0.03, duration - 0.04));
  gain.gain.linearRampToValueAtTime(0, at + duration);
  osc.connect(gain).connect(context.destination);
  osc.start(at);
  osc.stop(at + duration + 0.02);
  ringing.add(osc);
  osc.onended = () => {
    ringing.delete(osc);
    try { gain.disconnect(); } catch { /* уже отключён */ }
  };
}

function ringOnce(kind: RingKind) {
  const context = audio();
  if (!context) return;
  void context.resume().catch(() => undefined);
  unlock(context);
  const t = context.currentTime + 0.03;
  if (kind === 'incoming') {
    // Две пары нот: «дрин-дрин», не слишком высоко и не резко.
    beep(context, 784, t, 0.16, 0.08);
    beep(context, 988, t + 0.2, 0.16, 0.07);
    beep(context, 784, t + 0.64, 0.16, 0.08);
    beep(context, 988, t + 0.84, 0.16, 0.07);
  } else {
    // Гудок зуммера: длинный, тихий, раз в несколько секунд.
    beep(context, 425, t, 0.85, 0.05);
  }
}

export function startRingtone(kind: RingKind) {
  stopRingtone();
  ringOnce(kind);
  ringTimer = window.setInterval(() => ringOnce(kind), kind === 'incoming' ? 2800 : 3800);
}

export function stopRingtone() {
  if (ringTimer !== null) {
    window.clearInterval(ringTimer);
    ringTimer = null;
  }
  ringing.forEach((osc) => {
    try { osc.stop(); } catch { /* уже остановлен */ }
  });
  ringing.clear();
}

export function playConnectChime() {
  const context = audio();
  if (!context) return;
  void context.resume().catch(() => undefined);
  const t = context.currentTime + 0.02;
  beep(context, 660, t, 0.1, 0.04);
  beep(context, 990, t + 0.12, 0.16, 0.035);
}
