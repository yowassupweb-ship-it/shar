/**
 * Звук звонка: гудки у звонящего, трель у принимающего и короткий «дзынь»
 * после соединения.
 *
 * Синтез на Web Audio, без файлов: звонок должен звучать и в вебе, и в Shar OS,
 * а лишние ассеты в бандле не нужны. Контекст создаём лениво и переиспользуем.
 *
 * Важно: остановка должна быть слышимой сразу. Поэтому у каждого тона помним не
 * только осциллятор, но и его громкость — `osc.stop()` в некоторых движках
 * срабатывает не мгновенно, а `gain = 0` глушит тон в тот же кадр.
 */

type RingKind = 'incoming' | 'outgoing';

type Voice = { osc: OscillatorNode; gain: GainNode };

let ctx: AudioContext | null = null;
let ringTimer: number | null = null;
let unlockBound = false;
/** Только тоны самого рингтона: «дзынь» соединения в этот набор не попадает. */
const ringing = new Set<Voice>();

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

function beep(
  context: AudioContext,
  frequency: number,
  at: number,
  duration: number,
  volume: number,
  track = false,
) {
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
  if (!track) {
    osc.onended = () => {
      try { osc.disconnect(); gain.disconnect(); } catch { /* уже отключён */ }
    };
    return;
  }
  const voice: Voice = { osc, gain };
  ringing.add(voice);
  osc.onended = () => {
    ringing.delete(voice);
    try { osc.disconnect(); gain.disconnect(); } catch { /* уже отключён */ }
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
    beep(context, 784, t, 0.16, 0.08, true);
    beep(context, 988, t + 0.2, 0.16, 0.07, true);
    beep(context, 784, t + 0.64, 0.16, 0.08, true);
    beep(context, 988, t + 0.84, 0.16, 0.07, true);
  } else {
    // Гудок зуммера: длинный, тихий, раз в несколько секунд.
    beep(context, 425, t, 0.85, 0.05, true);
  }
}

export function startRingtone(kind: RingKind) {
  stopRingtone();
  console.info('[calls]', 'ringtone', JSON.stringify({ action: 'start', kind }));
  ringOnce(kind);
  ringTimer = window.setInterval(() => ringOnce(kind), kind === 'incoming' ? 2800 : 3800);
}

/** Гасит и интервал, и все уже звучащие тоны — без «хвоста» после ответа. */
export function stopRingtone() {
  if (ringTimer !== null) {
    window.clearInterval(ringTimer);
    ringTimer = null;
  }
  if (ringing.size) console.info('[calls]', 'ringtone', JSON.stringify({ action: 'stop', tones: ringing.size }));
  const now = ctx?.currentTime ?? 0;
  ringing.forEach(({ osc, gain }) => {
    // Сначала громкость в ноль: даже если stop() ниже не сработает, звук исчезнет.
    try {
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(0, now);
    } catch { /* узел уже отключён */ }
    try { osc.stop(now); } catch { /* уже остановлен */ }
    try { osc.disconnect(); gain.disconnect(); } catch { /* уже отключён */ }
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
