/**
 * Живая аватарка звонка: мягкие волны и кольца вокруг фото.
 *
 * Это тот же рендер, что в демо SHAR-call-pulse, без демо-обвязки: canvas
 * рисует «гудки», пока идёт вызов, и дышит голосом собеседника, когда он
 * говорит. Уровень берём из его аудиопотока (AnalyserNode), микрофон не
 * слушаем — своё эхо в аватарке не нужно.
 *
 * Предпочтение «меньше движения» уважается: волны замирают, остаётся ровный
 * ободок.
 */

export type PulseMode = 'ringing' | 'speaking' | 'idle';

interface PulseOptions {
  mode?: PulseMode;
  color?: string;
  /** Не запускать собственный requestAnimationFrame (для тестов/ручного draw). */
  manual?: boolean;
}

export interface CallPulse {
  attachStream: (stream: MediaStream, existingContext?: AudioContext) => Promise<void>;
  detachStream: () => void;
  setLevel: (value: number, frequencyBands?: number[]) => void;
  setMode: (mode: PulseMode) => void;
  setColor: (color: string) => void;
  draw: (time?: number) => void;
  destroy: () => void;
}

const TAU = Math.PI * 2;
const clamp = (n: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, n));

export function createCallPulse(canvas: HTMLCanvasElement, options: PulseOptions = {}): CallPulse {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  let mode: PulseMode = options.mode ?? 'ringing';
  let color = options.color ?? '#4898ED';
  let level = 0;
  let target = 0;
  const bands = [0, 0, 0];
  let targetBands = [0, 0, 0];
  let animation = 0;
  let last = 0;
  let start = performance.now();
  let destroyed = false;
  let analyser: AnalyserNode | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let audioContext: AudioContext | null = null;
  let ownContext = false;
  let samples: Float32Array | null = null;
  let spectrum: Uint8Array | null = null;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let lastSize = 0;

  canvas.setAttribute('aria-hidden', 'true');
  Object.assign(canvas.style, {
    position: 'absolute',
    left: '50%',
    top: '50%',
    width: '174%',
    height: '174%',
    transform: 'translate(-50%, -50%)',
    pointerEvents: 'none',
    zIndex: '0',
  });

  const dpr = () => Math.min(window.devicePixelRatio || 1, 2);

  function circle(r: number, alpha: number, line: number) {
    ctx!.beginPath();
    ctx!.arc(100, 100, r, 0, TAU);
    ctx!.globalAlpha = alpha;
    ctx!.strokeStyle = color;
    ctx!.lineWidth = line;
    ctx!.stroke();
  }

  function softShape(t: number, power: number, index: number, alpha: number, filled: boolean) {
    const n = 96;
    const drift = t * (index === 0 ? 0.7 : -0.53);
    ctx!.beginPath();
    for (let i = 0; i <= n; i++) {
      const a = (TAU * (i % n)) / n;
      const wave = (0.50 + 0.50 * Math.sin(3 * a + drift + index * 1.6)) * 0.52
        + (0.50 + 0.50 * Math.sin(5 * a - drift * 1.17 + index * 0.8)) * 0.30
        + (0.50 + 0.50 * Math.sin(7 * a + drift * 0.75)) * 0.18;
      const tone = (bands[0] * Math.sin(3 * a + drift) + bands[1] * Math.cos(5 * a - drift) + bands[2] * Math.sin(7 * a + drift)) * 1.6;
      const r = 58.3 + (3 + index * 4.2) * power + 25 * power * wave + tone * power;
      const x = 100 + r * Math.cos(a);
      const y = 100 + r * Math.sin(a);
      if (!i) ctx!.moveTo(x, y); else ctx!.lineTo(x, y);
    }
    ctx!.closePath();
    ctx!.globalAlpha = alpha;
    if (filled) {
      const g = ctx!.createRadialGradient(100, 100, 51, 100, 100, 96);
      g.addColorStop(0, color);
      g.addColorStop(1, 'transparent');
      ctx!.fillStyle = g;
      ctx!.fill();
    } else {
      ctx!.strokeStyle = color;
      ctx!.lineWidth = 1.05;
      ctx!.stroke();
    }
  }

  function sample() {
    if (!analyser || !audioContext || audioContext.state !== 'running' || !samples || !spectrum) return;
    analyser.getFloatTimeDomainData(samples as Float32Array<ArrayBuffer>);
    let sum = 0;
    for (const v of samples) sum += v * v;
    const rms = Math.sqrt(sum / samples.length);
    // Гейт убирает шум комнаты; логарифм сохраняет тихую речь.
    const normalized = clamp((20 * Math.log10(Math.max(rms, 1e-7)) + 53) / 35);
    target = normalized < 0.08 ? 0 : Math.pow(normalized, 0.88);
    analyser.getByteFrequencyData(spectrum as Uint8Array<ArrayBuffer>);
    const hz = audioContext.sampleRate / analyser.fftSize;
    const ranges: [number, number, number][] = [[0, 85, 330], [1, 330, 1300], [2, 1300, 3600]];
    for (const [j, lo, hi] of ranges) {
      let value = 0;
      let count = 0;
      for (let k = Math.max(1, Math.floor(lo / hz)); k < Math.min(spectrum.length, Math.ceil(hi / hz)); k++) {
        value += spectrum[k];
        count++;
      }
      targetBands[j] = count ? value / count / 255 : 0;
    }
  }

  function draw(time = performance.now()) {
    if (destroyed || !ctx) return;
    const dt = last ? Math.min(0.1, Math.max(0, (time - last) / 1000)) : 1 / 60;
    last = time;
    const t = (time - start) / 1000;
    const size = Math.round(Math.max(canvas.clientWidth, 160) * dpr());
    if (lastSize !== size) {
      canvas.width = size;
      canvas.height = size;
      lastSize = size;
    }
    ctx.setTransform(size / 200, 0, 0, size / 200, 0, 0);
    ctx.clearRect(0, 0, 200, 200);
    if (mode === 'idle') return;

    if (mode === 'ringing') {
      const clock = reduced.matches ? 0.36 : t / 2.5;
      const breath = 0.5 + 0.5 * Math.sin((t * TAU) / 2.5);
      const gradient = ctx.createRadialGradient(100, 100, 53, 100, 100, 85);
      gradient.addColorStop(0, color);
      gradient.addColorStop(1, 'transparent');
      ctx.globalAlpha = 0.13 + 0.04 * (reduced.matches ? 0 : breath);
      ctx.fillStyle = gradient;
      ctx.beginPath();
      ctx.arc(100, 100, 85, 0, TAU);
      ctx.fill();
      circle(59.3, 0.44, 1.15);
      for (let i = 0; i < 3; i++) {
        const phase = (((clock + i / 3) % 1) + 1) % 1;
        const r = 59 + 35 * (1 - Math.pow(1 - phase, 1.32));
        const alpha = 0.66 * Math.sin(Math.PI * phase) * Math.pow(1 - phase, 0.75);
        circle(r, alpha, 1.15 * (1 - phase) + 0.42);
      }
    } else {
      sample();
      const k = 1 - Math.exp(-dt / (target > level ? 0.055 : 0.24));
      level += (target - level) * k;
      for (let i = 0; i < 3; i++) bands[i] += (targetBands[i] - bands[i]) * (1 - Math.exp(-dt / 0.13));
      const p = reduced.matches ? 0 : level;
      softShape(t, p, 2, 0.29 * p, true);
      softShape(t, p, 1, 0.28 * p, true);
      softShape(t, p, 0, 0.60 * p, true);
      softShape(t, p, 2, 0.50 * p, false);
      softShape(t, p, 0, 0.76 * p, false);
      circle(58.5, 0.20 + 0.27 * p, 1);
    }
    ctx.globalAlpha = 1;
  }

  function frame(t: number) {
    draw(t);
    if (!destroyed) animation = requestAnimationFrame(frame);
  }
  if (!options.manual) animation = requestAnimationFrame(frame);

  function detachStream() {
    source?.disconnect();
    analyser?.disconnect();
    if (ownContext && audioContext && audioContext.state !== 'closed') audioContext.close().catch(() => undefined);
    analyser = null;
    source = null;
    audioContext = null;
    ownContext = false;
    target = 0;
    targetBands = [0, 0, 0];
  }

  return {
    async attachStream(stream: MediaStream, existingContext?: AudioContext) {
      detachStream();
      if (!stream?.getAudioTracks().length) return;
      audioContext = existingContext ?? new AudioContext();
      ownContext = !existingContext;
      const context = audioContext;
      analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.65;
      source = context.createMediaStreamSource(stream);
      source.connect(analyser);
      // Выход в destination не подключаем: звук звонка играет отдельный <audio>/<video>.
      samples = new Float32Array(analyser.fftSize);
      spectrum = new Uint8Array(analyser.frequencyBinCount);
      if (context.state === 'suspended') await context.resume();
    },
    detachStream,
    setLevel(value, frequencyBands) {
      target = clamp(Number.isFinite(value) ? value : 0);
      if (frequencyBands) targetBands = [0, 1, 2].map((i) => clamp(frequencyBands[i] ?? 0));
      else targetBands = [target * 0.6, target * 0.4, target * 0.2];
    },
    setMode(value) {
      mode = value;
      start = performance.now();
      if (mode !== 'speaking') {
        level = 0;
        target = 0;
      }
    },
    setColor(value) { color = value; },
    draw,
    destroy() {
      destroyed = true;
      if (animation) cancelAnimationFrame(animation);
      detachStream();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    },
  };
}
