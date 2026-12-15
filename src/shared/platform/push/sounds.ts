// ── UI sounds ────────────────────────────────────────────────────────────────
// Notification, message, call and ringtone assets live in /public/sounds.
// The approved set was generated for Shar; state stays in localStorage so it
// works without a network round-trip and is readable from anywhere.

const LS_MSG_SOUNDS    = 'shar_message_sounds';   // 'on' | 'off' (default on)
const LS_RINGTONE      = 'shar_ringtone';         // builtin id | 'custom'
const LS_RINGTONE_CUS  = 'shar_ringtone_custom';  // data: URL of an uploaded file
const LS_NOTIFY_VOLUME = 'shar_notification_volume'; // 0…2 (1 = как раньше)

const SOUND_ROOT = '/sounds';

/** URL of a shipped sound file, for callers that need an <audio> element. */
export function soundUrl(name: string): string {
  return `${SOUND_ROOT}/${name}`;
}

function clampVolume(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function prepare(name: string, volume: number, loop = false): HTMLAudioElement | null {
  if (typeof window === 'undefined' || typeof Audio === 'undefined') return null;
  try {
    const audio = new Audio(soundUrl(name));
    audio.volume = clampVolume(volume);
    audio.loop = loop;
    audio.preload = 'auto';
    return audio;
  } catch {
    return null;
  }
}

/**
 * Play one shipped sound. Returns the element so the caller can stop it;
 * autoplay rejection is swallowed (the browser will allow it after a gesture).
 */
export function playSoundFile(name: string, volume = 0.5, loop = false): HTMLAudioElement | null {
  const audio = prepare(name, volume, loop);
  if (!audio) return null;
  void audio.play().catch(() => undefined);
  return audio;
}

// Short UI sounds are tiny; preload them once so the first notification is not
// delayed by a network round-trip.
const PRELOAD = [
  'notify.wav', 'sent.wav', 'tap.wav', 'toggle.wav',
  'ui-error.wav', 'ui-success.wav',
  'call-connect.wav', 'call-end.wav', 'call-missed.wav', 'ringback-loop.wav',
];
if (typeof window !== 'undefined') {
  const warm = () => {
    for (const name of PRELOAD) {
      const audio = prepare(name, 0);
      if (audio) audio.load();
    }
  };
  if (document.readyState === 'complete') warm();
  else window.addEventListener('load', warm, { once: true });
}

// ── Volume and toggles ───────────────────────────────────────────────────────

/** Громкость сигналов уведомлений: 0 — тишина, 1 — как раньше, до 2 — вдвое громче. */
export function getNotificationVolume(): number {
  if (typeof window === 'undefined') return 1;
  const stored = localStorage.getItem(LS_NOTIFY_VOLUME);
  const raw = Number(stored);
  return stored !== null && Number.isFinite(raw) ? Math.max(0, Math.min(2, raw)) : 1;
}
export function setNotificationVolume(volume: number): void {
  if (typeof window === 'undefined') return;
  const clamped = Math.max(0, Math.min(2, volume));
  localStorage.setItem(LS_NOTIFY_VOLUME, String(clamped));
  // Карточки уведомлений рисует главный процесс Electron — звук в них играет он, ему и сообщаем.
  try { window.sharDesktop?.notifications?.setVolume(clamped); } catch { /* не Electron */ }
}

export function messageSoundsEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  return localStorage.getItem(LS_MSG_SOUNDS) !== 'off';
}
export function setMessageSoundsEnabled(on: boolean): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(LS_MSG_SOUNDS, on ? 'on' : 'off');
}

/** Кто сейчас в системе — чтобы проверять личный мьют чата (`chat_muted:<chatId>:<uid>`). */
let _soundsUserId: string | null = null;
export function setSoundsUserId(userId: string | null): void {
  _soundsUserId = userId ? String(userId) : null;
}

/** Уведомления чата выключены? Важные сообщения с «!» в начале звучат всегда. */
export function isChatMutedForSound(chatId?: string | null, important = false): boolean {
  if (!chatId || important || typeof window === 'undefined') return false;
  try {
    if (_soundsUserId) return localStorage.getItem(`chat_muted:${chatId}:${_soundsUserId}`) === 'true';
    const prefix = `chat_muted:${chatId}:`;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix) && localStorage.getItem(key) === 'true') return true;
    }
  } catch { /* нет хранилища — не глушим */ }
  return false;
}

// ── Message and notification sounds ──────────────────────────────────────────

let _lastNotifyAt = 0;
/**
 * Один звук на все уведомления. Дебаунс общий: пуш, SSE и приход сообщения
 * могут обнаружить одно и то же событие и не должны играть дважды.
 */
function playNotification(volume: number): void {
  const now = Date.now();
  if (now - _lastNotifyAt < 800) return;
  _lastNotifyAt = now;
  playSoundFile('notify.wav', volume);
}

/** Один звук на все уведомления: колокол → бас (500 мс). */
export function playMessageSound(dir: 'in' | 'out', opts?: { chatId?: string | null; important?: boolean }): void {
  if (!messageSoundsEnabled()) return;
  if (isChatMutedForSound(opts?.chatId, opts?.important)) return;
  const volume = getNotificationVolume();
  if (volume <= 0.01) return;
  // Sent is deliberately quieter: it confirms an action the user just took.
  // Until a dedicated sent sound is approved, the soft tap is used.
  if (dir === 'out') playSoundFile('sent.wav', 0.34 * volume);
  else playNotification(0.62 * volume);
}

/** Push/mention bell — the same single notification sound, via the shared debounce. */
export function playBellStrike(opts?: { chatId?: string | null; important?: boolean }): void {
  if (!messageSoundsEnabled()) return;
  if (isChatMutedForSound(opts?.chatId, opts?.important)) return;
  const volume = getNotificationVolume();
  if (volume <= 0.01) return;
  playNotification(0.65 * volume);
}

export type UiSound = 'tap' | 'toggle' | 'error' | 'success';

const UI_FILES: Record<UiSound, { file: string; volume: number }> = {
  tap:    { file: 'tap.wav',       volume: 0.32 },
  toggle: { file: 'toggle.wav',    volume: 0.30 },
  error:  { file: 'ui-error.wav',  volume: 0.50 },
  success:{ file: 'ui-success.wav',volume: 0.46 },
};

/** Короткие звуки интерфейса: нажатие, тумблер, ошибка, успех. */
export function playUiSound(kind: UiSound): void {
  const entry = UI_FILES[kind];
  const volume = getNotificationVolume();
  if (volume <= 0.01) return;
  playSoundFile(entry.file, entry.volume * volume);
}

// ── Ringtones ────────────────────────────────────────────────────────────────

export type RingtoneDef = { id: string; name: string; src: string };

export const DEFAULT_RINGTONE_ID = 'pink-floyd';

// Order is the order in Settings: the default first.
export const BUILTIN_RINGTONES: RingtoneDef[] = [
  { id: 'pink-floyd', name: 'Atmosphere',   src: soundUrl('ringtones/ringtone-pink-floyd.mp3') },
  { id: 'svetlyi',    name: 'Light',        src: soundUrl('ringtones/ringtone-svetlyi.mp3') },
  { id: 'tihiy',      name: 'Lonely',       src: soundUrl('ringtones/ringtone-tihiy.mp3') },
  { id: 'nu-disco',   name: 'Disco',        src: soundUrl('ringtones/ringtone-nu-disco.mp3') },
  { id: 'disturbed',  name: 'Ultimate Epic', src: soundUrl('ringtones/ringtone-disturbed.mp3') },
  { id: 'lofi',       name: 'LoFi',         src: soundUrl('ringtones/ringtone-lofi.mp3') },
  { id: 'jazzhop',    name: 'Jazz Hop',     src: soundUrl('ringtones/ringtone-jazzhop.mp3') },
  { id: 'acoustic',   name: 'Acoustic',     src: soundUrl('ringtones/ringtone-acoustic.mp3') },
];

// Old synthesized ids keep working after the switch to assets.
const LEGACY_RINGTONE: Record<string, string> = {
  classic: 'pink-floyd',
  marimba: 'tihiy',
  pulse: 'svetlyi',
  chimes: 'nu-disco',
  ripple: 'disturbed',
};

export function getRingtoneId(): string {
  if (typeof window === 'undefined') return DEFAULT_RINGTONE_ID;
  const stored = localStorage.getItem(LS_RINGTONE) || '';
  const mapped = LEGACY_RINGTONE[stored] || stored;
  if (mapped === 'custom' && getCustomRingtone()) return 'custom';
  return BUILTIN_RINGTONES.some((r) => r.id === mapped) ? mapped : DEFAULT_RINGTONE_ID;
}
export function setRingtoneId(id: string): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(LS_RINGTONE, id);
}
export function getCustomRingtone(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(LS_RINGTONE_CUS);
}
export function setCustomRingtone(dataUrl: string): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(LS_RINGTONE_CUS, dataUrl);
}

/** The audio source for the currently selected ringtone, built-in or uploaded. */
export function getRingtoneSource(id = getRingtoneId()): string | null {
  if (id === 'custom') return getCustomRingtone();
  return BUILTIN_RINGTONES.find((r) => r.id === id)?.src || null;
}

export function ringtoneName(id: string): string {
  if (id === 'custom') return 'Свой рингтон';
  return BUILTIN_RINGTONES.find((r) => r.id === id)?.name || 'Рингтон';
}

// Preview one pass in Settings; returns a stop() function.
export function previewRingtone(id: string): () => void {
  const src = getRingtoneSource(id);
  if (!src || typeof Audio === 'undefined') return () => {};
  let audio: HTMLAudioElement | null = null;
  try {
    audio = new Audio(src);
    audio.volume = 0.85;
    void audio.play().catch(() => undefined);
  } catch {
    return () => {};
  }
  if (!audio) return () => {};
  const current = audio;
  return () => {
    try { current.pause(); current.currentTime = 0; } catch { /* already stopped */ }
  };
}
