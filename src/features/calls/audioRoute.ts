/**
 * Маршрут звука звонка: громкая связь ↔ ушной динамик.
 *
 * На iPhone у веб-звонка звук по умолчанию идёт в динамик (WebKit включает
 * AVAudioSessionCategoryOptionDefaultToSpeaker для play-and-record). Просто
 * переключить navigator.audioSession.type нельзя: режим play-and-record всё
 * равно остаётся громкой связью, а playback ломает захват микрофона.
 * Единственный рабочий путь на iOS 18.4+ — выбрать устройство вывода через
 * HTMLMediaElement.setSinkId(): «Ушной динамик» (receiver) для обычного
 * режима и «Динамик» (speaker) для громкой. При этом WebKit снимает
 * DefaultToSpeaker и переводит сессию в голосовой режим.
 *
 * setSinkId на iOS требует пользовательского жеста, а React-эффекты
 * выполняются уже после него. Поэтому:
 *  - список устройств кэшируем заранее (после разрешения на микрофон);
 *  - переключение применяем синхронно прямо в обработчике нажатия;
 *  - звук всех звонков (1:1 и встреч) играет через один скрытый <audio>,
 *    который создан заранее и уже имеет нужный sink.
 */

type SinkableMedia = HTMLMediaElement & {
  setSinkId?: (id: string) => Promise<void>;
  sinkId?: string;
};

export interface AudioOutputsInfo {
  outputs: MediaDeviceInfo[];
  speakerId: string | null;
  receiverId: string | null;
  hasHeadset: boolean;
}

export interface RouteTarget {
  /** Что передать в setSinkId: id устройства или '' (системный по умолчанию). */
  sinkId: string;
  /** Что положить в состояние audioOutputId (null — системный по умолчанию). */
  outputId: string | null;
}

const EMPTY_INFO: AudioOutputsInfo = {
  outputs: [],
  speakerId: null,
  receiverId: null,
  hasHeadset: false,
};

const HEADSET_RE = /headset|headphone|bluetooth|airpods|earpods|наушник|гарнитур|hands[- ]?free|earbuds|\bbuds\b/i;
// «Ушной динамик» тоже содержит «динамик», поэтому проверяем получатель раньше.
const RECEIVER_RE = /earpiece|receiver|ушн|разговорн|трубк|built[- ]?in|при[её]мник/i;
const SPEAKER_RE = /speaker|loudspeaker|динамик|громк/i;
const IPHONE_RECEIVER_RE = /^iphone(?:\s*\d+)?$/i;

export function isIOSDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  // iPadOS в настольном режиме представляется как Macintosh с сенсором.
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

export function canSelectSink(): boolean {
  return typeof HTMLMediaElement !== 'undefined'
    && typeof (HTMLMediaElement.prototype as SinkableMedia).setSinkId === 'function';
}

type OutputKind = 'headset' | 'receiver' | 'speaker' | 'unknown';

function classifyOutput(label: string | undefined | null): OutputKind {
  const text = String(label || '').trim();
  if (!text) return 'unknown';
  if (HEADSET_RE.test(text)) return 'headset';
  if (RECEIVER_RE.test(text)) return 'receiver';
  if (SPEAKER_RE.test(text)) return 'speaker';
  if (IPHONE_RECEIVER_RE.test(text)) return 'receiver';
  return 'unknown';
}

function classifyOutputs(outputs: MediaDeviceInfo[]): AudioOutputsInfo {
  const real = outputs.filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
  const items = real.map((d) => ({ device: d, kind: classifyOutput(d.label) }));
  let speakerId = items.find((x) => x.kind === 'speaker')?.device.deviceId || null;
  const receiverId = items.find((x) => x.kind === 'receiver')?.device.deviceId || null;
  const hasHeadset = items.some((x) => x.kind === 'headset');
  // Локализованное название трубки на iPhone нам незнакомо — если динамик
  // нашёлся, а рядом есть одно непонятное встроенное устройство, это он.
  if (isIOSDevice() && !receiverId && !hasHeadset && speakerId) {
    const unknown = items.find((x) => x.kind === 'unknown');
    if (unknown) return { outputs: real, speakerId, receiverId: unknown.device.deviceId, hasHeadset };
  }
  if (!speakerId && isIOSDevice() && receiverId && !hasHeadset) {
    const unknownSpeaker = items.find((x) => x.kind === 'unknown');
    if (unknownSpeaker) speakerId = unknownSpeaker.device.deviceId;
  }
  return { outputs: real, speakerId, receiverId, hasHeadset };
}

let cachedInfo: AudioOutputsInfo = EMPTY_INFO;
let refreshing: Promise<AudioOutputsInfo> | null = null;
let loggedKey = '';

/** Обновить список устройств вывода. Вызывать после разрешения на микрофон и на devicechange. */
export function refreshAudioOutputs(): Promise<AudioOutputsInfo> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
    return Promise.resolve(cachedInfo);
  }
  if (refreshing) return refreshing;
  refreshing = navigator.mediaDevices.enumerateDevices()
    .then((all) => {
      cachedInfo = classifyOutputs(all.filter((d) => d.kind === 'audiooutput'));
      const key = JSON.stringify({
        ios: isIOSDevice(),
        sink: canSelectSink(),
        outputs: cachedInfo.outputs.map((d) => ({ id: d.deviceId.slice(0, 8), label: d.label })),
      });
      if (key !== loggedKey) {
        loggedKey = key;
        console.info('[calls]', 'audio-outputs', JSON.stringify({
          ios: isIOSDevice(),
          sink: canSelectSink(),
          speaker: cachedInfo.speakerId ? 'yes' : 'no',
          receiver: cachedInfo.receiverId ? 'yes' : 'no',
          headset: cachedInfo.hasHeadset,
          outputs: cachedInfo.outputs.map((d) => d.label || 'без названия'),
        }));
      }
      return cachedInfo;
    })
    .catch(() => cachedInfo)
    .finally(() => { refreshing = null; });
  return refreshing;
}

export function getAudioOutputsInfo(): AudioOutputsInfo {
  return cachedInfo;
}

/**
 * Куда направить звук для громкой (on=true) или обычной (on=false) связи.
 * На iOS «обычная» — это явный выбор ушного динамика: системный маршрут
 * по умолчанию в play-and-record идёт в громкую связь.
 */
export function routeTargetForSpeaker(on: boolean, info: AudioOutputsInfo = cachedInfo): RouteTarget {
  const ios = isIOSDevice();
  if (on) {
    if (info.speakerId) return { sinkId: info.speakerId, outputId: info.speakerId };
    return { sinkId: '', outputId: null };
  }
  if (!ios) return { sinkId: '', outputId: null };
  // С подключённой гарнитурой «обычный» режим — системный маршрут (она сама
  // выбирает наушники/Bluetooth); без неё — принудительно ушной динамик.
  if (info.hasHeadset) return { sinkId: '', outputId: null };
  if (info.receiverId) return { sinkId: info.receiverId, outputId: info.receiverId };
  return { sinkId: '', outputId: null };
}

// ── Применение sink к медиаэлементам ────────────────────────────────────────

const mediaElements = new Set<HTMLMediaElement>();
let audioHost: HTMLAudioElement | null = null;
let hostRawStream: MediaStream | null = null;
let hostPlayStream: MediaStream | null = null;
let routeDeviceId: string | null = null;
let routeConfirmed = false;
const appliedSink = new WeakMap<HTMLMediaElement, string>();
const pendingSink = new WeakMap<HTMLMediaElement, Promise<boolean>>();

// ── Тихий второй аудиотрек для iOS ─────────────────────────────────────────
// В WebKit до исправления 318149@main (iOS 26.x) setSinkId на WebRTC-потоке
// с единственным аудиотреком молча сбрасывался при старте микшера. Если в
// потоке есть второй аудиотрек (даже беззвучный), выбор устройства держится.
// Поэтому на iOS к воспроизводимому потоку добавляем тихий трек WebAudio и
// после смены маршрута коротко перезапускаем его рендерер.
let companionCtx: AudioContext | null = null;
let companionTrack: MediaStreamTrack | null = null;
const companionWrappers = new Map<MediaStream, MediaStream>();
let companionNudgeTimers: number[] = [];

/** Создаёт (и по возможности будит) тихий WebAudio-трек. Вызывать в жесте. */
export function primeIOSAudioCompanion(): void {
  if (!isIOSDevice() || !canSelectSink() || typeof window === 'undefined') return;
  try {
    if (!companionCtx) {
      const Ctor = window.AudioContext
        || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      const ctx = new Ctor();
      const dest = ctx.createMediaStreamDestination();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      gain.gain.value = 0;
      osc.frequency.value = 40;
      osc.connect(gain);
      gain.connect(dest);
      osc.start();
      companionCtx = ctx;
      companionTrack = dest.stream.getAudioTracks()[0] || null;
    }
    if (companionCtx.state === 'suspended') void companionCtx.resume().catch(() => undefined);
  } catch {
    companionCtx = null;
    companionTrack = null;
  }
}

/** Версия потока для воспроизведения: на iOS с тихим вторым аудиотреком. */
export function withIOSPlaybackStream(stream: MediaStream): MediaStream {
  if (!isIOSDevice() || !canSelectSink()) return stream;
  primeIOSAudioCompanion();
  if (!companionTrack) return stream;
  const known = companionWrappers.get(stream);
  if (known) return known;
  const audioTracks = [...stream.getAudioTracks()];
  if (!audioTracks.length) return stream;
  const wrapper = new MediaStream([...audioTracks, companionTrack]);
  companionWrappers.set(stream, wrapper);
  return wrapper;
}

function playbackStream(stream: MediaStream): MediaStream {
  return withIOSPlaybackStream(stream);
}

/** Закрепить ушной динамик после старта нового удалённого потока (iOS 26.x). */
export function nudgeIOSReceiverRoute(): void {
  nudgeReceiverIfNeeded();
}

function wantsReceiverRoute(): boolean {
  return Boolean(cachedInfo.receiverId && routeDeviceId === cachedInfo.receiverId);
}

/** Перезапуск рендерера тихого трека: закрепляет выбранный ушной динамик после микшера WebRTC. */
export function scheduleIOSCompanionNudge(delay = 180): void {
  if (!isIOSDevice() || !companionTrack || typeof window === 'undefined') return;
  const timer = window.setTimeout(() => {
    companionNudgeTimers = companionNudgeTimers.filter((t) => t !== timer);
    const track = companionTrack;
    if (!track) return;
    try {
      track.enabled = false;
      window.setTimeout(() => {
        try { track.enabled = true; } catch { /* трек уже остановлен */ }
      }, 60);
    } catch { /* контекст закрыт */ }
  }, delay);
  companionNudgeTimers.push(timer);
}

function nudgeReceiverIfNeeded(): void {
  if (!wantsReceiverRoute()) return;
  // Два раза с разной задержкой: асинхронный старт микшера WebRTC и запуск
  // AudioContext после permission prompt приходят не мгновенно.
  scheduleIOSCompanionNudge(160);
  scheduleIOSCompanionNudge(700);
}

function closeIOSCompanion(): void {
  for (const timer of companionNudgeTimers) window.clearTimeout(timer);
  companionNudgeTimers = [];
  companionWrappers.clear();
  try { companionTrack?.stop(); } catch { /* уже остановлен */ }
  companionTrack = null;
  if (companionCtx) {
    const ctx = companionCtx;
    companionCtx = null;
    void ctx.close().catch(() => undefined);
  }
}

export function applySink(el: HTMLMediaElement, deviceId: string, quiet = true): Promise<boolean> {
  const sinkable = el as SinkableMedia;
  if (typeof sinkable.setSinkId !== 'function') return Promise.resolve(false);
  const target = deviceId || '';
  if (appliedSink.get(el) === target) return Promise.resolve(true);
  const current = pendingSink.get(el);
  if (current) return current.then((ok) => (ok ? applySink(el, target, quiet) : false));
  // Свежий элемент уже играет в системный выход — лишний вызов не нужен
  // (на iOS он к тому же требует жеста и отклоняется вне нажатия).
  if (target === '' && !appliedSink.has(el) && (!sinkable.sinkId || sinkable.sinkId === '')) {
    appliedSink.set(el, target);
    return Promise.resolve(true);
  }
  const run = sinkable.setSinkId(target).then(() => {
    appliedSink.set(el, target);
    if (!quiet) console.info('[calls]', 'sink', JSON.stringify({ sink: target || 'default', applied: true }));
    return true;
  }).catch((err: unknown) => {
    if (!quiet) {
      console.warn('[calls]', 'sink-failed', JSON.stringify({
        sink: target || 'default',
        error: (err as { name?: string })?.name || String(err),
      }));
    }
    return false;
  }).finally(() => {
    if (pendingSink.get(el) === run) pendingSink.delete(el);
  });
  pendingSink.set(el, run);
  return run;
}

export function registerAudioMedia(el: HTMLMediaElement): () => void {
  mediaElements.add(el);
  return () => {
    mediaElements.delete(el);
    appliedSink.delete(el);
    pendingSink.delete(el);
  };
}

/** Скрытый <audio>, через который играет звук удалённого собеседника. */
export function ensureAudioHost(): HTMLAudioElement | null {
  if (typeof document === 'undefined') return null;
  if (audioHost && audioHost.isConnected) return audioHost;
  const el = document.createElement('audio');
  el.autoplay = true;
  el.setAttribute('playsinline', '');
  el.className = 'shcall-audio-sink';
  el.setAttribute('aria-hidden', 'true');
  el.style.cssText = 'position:fixed;left:-2px;bottom:-2px;width:1px;height:1px;opacity:0;pointer-events:none';
  document.body.appendChild(el);
  audioHost = el;
  registerAudioMedia(el);
  return el;
}

export function attachAudioHostStream(stream: MediaStream | null): void {
  if (typeof document === 'undefined') return;
  const el = stream ? ensureAudioHost() : audioHost;
  if (!el) return;
  if (!stream) {
    if (el.srcObject) {
      try { el.pause(); } catch { /* уже остановлен */ }
      el.srcObject = null;
    }
    return;
  }
  // Хосту нужны только звуковые дорожки: видео видеозвонка играет отдельный <video>.
  if (hostRawStream !== stream || !hostPlayStream) {
    const audioTracks = stream.getAudioTracks();
    if (!audioTracks.length) return;
    hostRawStream = stream;
    hostPlayStream = playbackStream(new MediaStream(audioTracks));
  }
  const playStream = hostPlayStream;
  if (el.srcObject === playStream) {
    el.muted = false;
    el.volume = 1;
    if (el.paused) void el.play?.().catch(() => undefined);
    nudgeReceiverIfNeeded();
    return;
  }
  el.srcObject = playStream;
  el.muted = false;
  el.volume = 1;
  console.info('[CallAudioHost]', 'stream', JSON.stringify({
    tracks: playStream.getTracks().map((t) => `${t.kind}:${t.readyState}`),
    sink: (el as SinkableMedia).sinkId || 'default',
  }));
  const start = () => {
    void el.play?.().then(() => {
      console.info('[CallAudioHost]', 'playing', JSON.stringify({ paused: el.paused, volume: el.volume }));
    }).catch((err: unknown) => {
      console.warn('[CallAudioHost]', 'play failed', (err as { name?: string })?.name || String(err));
    });
  };
  start();
  // Автоплей после асинхронного принятия звонка может быть заблокирован — повторяем по первому жесту.
  const retry = () => { if (el.srcObject === playStream && el.paused) start(); };
  window.addEventListener('pointerdown', retry, { once: true });
  window.addEventListener('keydown', retry, { once: true });
  nudgeReceiverIfNeeded();
}

/**
 * Применить sink ко всем известным медиаэлементам (и скрытому хосту).
 * Вызывать синхронно из обработчика нажатия: на iOS setSinkId без жеста
 * отклоняется с NotAllowedError.
 */
/**
 * Разбудить звук после блокировки экрана/возврата во вкладку: возобновляет WebAudio на iOS
 * и доигрывает медиаэлементы, которые браузер поставил на паузу в фоне.
 */
export function resumeAudioPlayback(): void {
  if (companionCtx && companionCtx.state === 'suspended') {
    void companionCtx.resume().catch(() => undefined);
  }
  const elements = new Set<HTMLMediaElement>(mediaElements);
  if (audioHost) elements.add(audioHost);
  for (const el of elements) {
    if (!el.srcObject) continue;
    if (!el.paused) continue;
    try {
      el.muted = false;
      if (!el.volume) el.volume = 1;
      void el.play?.().catch(() => undefined);
    } catch { /* элемент уже размонтирован */ }
  }
}

export function applySinkToAll(deviceId: string, quiet = true): Promise<boolean> {
  if (!canSelectSink()) return Promise.resolve(false);
  routeDeviceId = deviceId || '';
  routeConfirmed = false;
  ensureAudioHost();
  primeIOSAudioCompanion();
  const elements = Array.from(mediaElements);
  if (!elements.length) {
    routeConfirmed = routeDeviceId === '';
    return Promise.resolve(routeConfirmed);
  }
  // Сначала запускаем все setSinkId синхронно (жест ещё активен), потом ждём.
  const pending = elements.map((el) => applySink(el, routeDeviceId || '', quiet));
  nudgeReceiverIfNeeded();
  return Promise.all(pending).then((results) => {
    if (routeDeviceId === (deviceId || '')) routeConfirmed = results.some(Boolean);
    return results.some(Boolean);
  });
}

export function getRouteState(): { deviceId: string | null; confirmed: boolean } {
  return { deviceId: routeDeviceId, confirmed: routeConfirmed };
}

export function resetAudioRoute(): void {
  attachAudioHostStream(null);
  closeIOSCompanion();
  hostRawStream = null;
  hostPlayStream = null;
  routeDeviceId = null;
  routeConfirmed = false;
}
