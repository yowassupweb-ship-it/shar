/**
 * Звук звонка: выбранный рингтон у принимающего, гудок у звонящего и короткий
 * «дзынь» после соединения.
 *
 * Рингтоны — это готовые файлы из /public/sounds (включая загруженный свой).
 * Если браузер ещё не разрешил звук, остаётся синтезированный запасной вариант:
 * он звучит и в вебе, и в Shar OS и не оставляет звонок немым.
 */

import { getRingtoneSource, playSoundFile, soundUrl } from '@/shared/platform/push/sounds';

type RingKind = 'incoming' | 'outgoing';
type CallEvent = 'end' | 'missed';

type Voice = { osc: OscillatorNode; gain: GainNode };

let ctx: AudioContext | null = null;
let ringTimer: number | null = null;
let ringAudio: HTMLAudioElement | null = null;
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
    // Запасной синтез, если файл рингтона не разрешён браузером.
    beep(context, 784, t, 0.16, 0.08, true);
    beep(context, 988, t + 0.2, 0.16, 0.07, true);
    beep(context, 784, t + 0.64, 0.16, 0.08, true);
    beep(context, 988, t + 0.84, 0.16, 0.07, true);
  } else {
    beep(context, 425, t, 0.85, 0.05, true);
  }
}

function startSynthFallback(kind: RingKind) {
  ringOnce(kind);
  ringTimer = window.setInterval(() => ringOnce(kind), kind === 'incoming' ? 2800 : 3800);
}

/** Попробовать файл; вернуть false, если браузер не дал даже создать Audio. */
function startAsset(kind: RingKind): boolean {
  if (kind === 'outgoing') {
    if (typeof Audio === 'undefined') return false;
    try {
      // Один зацикленный файл: 1 с гудок + 3 с тишины. Интервал не нужен —
      // значит, hot-reload и повторные старты не наслаивают гудки друг на друга.
      const audio = new Audio(soundUrl('ringback-loop.wav'));
      audio.loop = true;
      audio.volume = 0.28;
      ringAudio = audio;
      const played = audio.play();
      if (played) {
        played.catch(() => {
          if (ringAudio !== audio) return;
          ringAudio = null;
          try { audio.pause(); } catch { /* уже остановлен */ }
          startSynthFallback('outgoing');
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  const src = getRingtoneSource();
  if (!src || typeof Audio === 'undefined') return false;
  try {
    const audio = new Audio(src);
    audio.loop = true;
    audio.volume = 0.9;
    ringAudio = audio;
    const played = audio.play();
    if (played) {
      played.catch(() => {
        if (ringAudio !== audio) return;
        ringAudio = null;
        try { audio.pause(); } catch { /* уже остановлен */ }
        startSynthFallback('incoming');
      });
    }
    return true;
  } catch {
    return false;
  }
}

export function startRingtone(kind: RingKind) {
  stopRingtone();
  console.info('[calls]', 'ringtone', JSON.stringify({ action: 'start', kind }));
  if (kind === 'incoming') {
    // Как в Telegram: короткая вибрация на входящий. На десктопе API нет — молча пропускаем.
    try { navigator.vibrate?.([280, 520, 280, 760]); } catch { /* не поддерживается */ }
  }
  if (!startAsset(kind)) startSynthFallback(kind);
}

/** Гасит и интервал, и выбранный рингтон, и уже звучащие тоны — без «хвоста». */
export function stopRingtone() {
  if (typeof navigator !== 'undefined') {
    try { navigator.vibrate?.(0); } catch { /* не поддерживается */ }
  }
  if (ringTimer !== null) {
    window.clearInterval(ringTimer);
    ringTimer = null;
  }
  if (ringAudio) {
    try { ringAudio.pause(); ringAudio.currentTime = 0; } catch { /* уже остановлен */ }
    ringAudio = null;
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
  const element = playSoundFile('call-connect.wav', 0.55);
  if (element) return;
  // Тот же запасной путь, что и у рингтона: два тихих тона.
  const context = audioContextSafe();
  if (!context) return;
  const t = context.currentTime + 0.02;
  beep(context, 660, t, 0.1, 0.04);
  beep(context, 990, t + 0.12, 0.16, 0.035);
}

export function playCallEvent(kind: CallEvent) {
  playSoundFile(kind === 'end' ? 'call-end.wav' : 'call-missed.wav', 0.5);
}

function audioContextSafe(): AudioContext | null {
  const context = audio();
  if (!context) return null;
  void context.resume().catch(() => undefined);
  return context;
}
