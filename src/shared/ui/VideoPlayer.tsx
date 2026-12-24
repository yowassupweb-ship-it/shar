import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Maximize, Minimize, Pause, PictureInPicture2, Play, RotateCcw, Volume1, Volume2, VolumeX } from 'lucide-react';
import { downloadOnClick } from '@/shared/platform/download';
import './videoPlayer.css';

interface VideoProps {
  src: string;
  name?: string;
  className?: string;
  width?: number;
  height?: number;
}

const rates = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const clamp = (n: number, max = 1) => Math.min(max, Math.max(0, n));
function time(value: number) {
  const s = Math.floor(Number.isFinite(value) ? value : 0);
  const two = (n: number) => String(n).padStart(2, '0');
  return (s >= 3600 ? Math.floor(s / 3600) + ':' : '') + two(Math.floor(s / 60) % 60) + ':' + two(s % 60);
}

// Один активный ролик в окне. Звонки, голосовые и предпросмотр камеры сюда не попадают.
let current: HTMLVideoElement | null = null;

export function VideoPlayer(props: VideoProps) {
  return <Player key={props.src} {...props} />;
}

function Player({ src, name = 'Видео', className = '', width, height }: VideoProps) {
  const root = useRef<HTMLDivElement>(null);
  const media = useRef<HTMLVideoElement>(null);
  const speedButton = useRef<HTMLButtonElement>(null);
  const resumeOnExpand = useRef(false);
  const idleTimer = useRef(0);
  const feedbackTimer = useRef(0);
  const [aspect, setAspect] = useState(width && height ? width / height : 16 / 9);
  const [duration, setDuration] = useState(0);
  const [position, setPosition] = useState(0);
  const [buffer, setBuffer] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState(false);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState(1);
  const [menu, setMenu] = useState(false);
  const [full, setFull] = useState(false);
  const [pip, setPip] = useState(false);
  const [idle, setIdle] = useState(false);
  const [preview, setPreview] = useState<number | null>(null);
  const [feedback, setFeedback] = useState('');
  const hidden = playing && idle && !menu && preview === null && !waiting && !pip;
  const action = ended ? 'Смотреть снова' : playing ? 'Пауза' : 'Воспроизвести';
  const sound = volume ? 'Выключить звук' : 'Включить звук';
  const expand = full ? 'Выйти из полноэкранного режима' : 'На весь экран';

  const wake = () => {
    window.clearTimeout(idleTimer.current);
    setIdle(false);
    idleTimer.current = window.setTimeout(() => setIdle(true), 2400);
  };
  const hint = (message: string) => {
    setFeedback(message);
    window.clearTimeout(feedbackTimer.current);
    feedbackTimer.current = window.setTimeout(() => setFeedback(''), 1100);
  };

  useEffect(() => {
    const v = media.current!;
    const sync = () => { setFull(document.fullscreenElement === root.current); setMenu(false); };
    const syncPip = () => setPip(document.pictureInPictureElement === v);
    document.addEventListener('fullscreenchange', sync);
    v.addEventListener('enterpictureinpicture', syncPip);
    v.addEventListener('leavepictureinpicture', syncPip);
    return () => {
      document.removeEventListener('fullscreenchange', sync);
      v.removeEventListener('enterpictureinpicture', syncPip);
      v.removeEventListener('leavepictureinpicture', syncPip);
      window.clearTimeout(idleTimer.current);
      window.clearTimeout(feedbackTimer.current);
      if (current === v) current = null;
      v.pause();
    };
  }, []);

  useEffect(() => {
    if (!menu && !full) return;
    const dismiss = (e: PointerEvent) => {
      if (!(e.target instanceof Element && root.current?.contains(e.target) && e.target.closest('.shv-speed, .shv-surface'))) setMenu(false);
    };
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      if (menu) { setMenu(false); speedButton.current?.focus({ preventScroll: true }); }
      else if (document.fullscreenElement === root.current) void document.exitFullscreen().catch(() => undefined);
    };
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('keydown', escape, true);
    };
  }, [menu, full]);

  const toggle = () => {
    const v = media.current!;
    wake();
    if (!v.paused) { v.pause(); return; }
    if (v.ended) v.currentTime = 0;
    setWaiting(true);
    void v.play().catch((err) => {
      setWaiting(false);
      if (err.name !== 'AbortError') setError(true);
    });
  };
  const seek = (value: number) => {
    if (!duration) return;
    const next = clamp(value, duration);
    media.current!.currentTime = next;
    setPosition(next);
    setEnded(false);
    wake();
  };
  const changeVolume = (level: number) => {
    const v = media.current!;
    v.volume = clamp(level);
    v.muted = v.volume === 0;
    wake();
  };
  const mute = () => {
    const v = media.current!;
    if (!v.volume) v.volume = 1;
    v.muted = volume > 0;
    wake();
  };
  const fullscreen = async () => {
    const v = media.current as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
    try {
      if (full) await document.exitFullscreen();
      else if (root.current?.requestFullscreen) await root.current.requestFullscreen();
      else if (v.webkitEnterFullscreen) v.webkitEnterFullscreen();
      else hint('Полный экран недоступен');
    } catch { hint('Полный экран недоступен'); }
    wake();
  };
  const picture = async () => {
    try {
      if (pip) await document.exitPictureInPicture();
      else await media.current!.requestPictureInPicture();
    } catch { hint('Отдельное окно недоступно'); }
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing || error) return;
    const target = e.target as HTMLElement;
    if (target.tagName === 'INPUT' && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
      e.stopPropagation();
      return;
    }
    if (e.code === 'Space' && target.closest('button')) { e.stopPropagation(); return; }
    const step = e.shiftKey ? 10 : 5;
    switch (e.code) {
      case 'Space': case 'KeyK': if (!e.repeat) toggle(); break;
      case 'KeyF': if (!e.repeat) void fullscreen(); break;
      case 'KeyM': if (!e.repeat) mute(); break;
      case 'ArrowLeft': case 'ArrowRight': {
        const delta = e.code === 'ArrowLeft' ? -step : step;
        seek(media.current!.currentTime + delta);
        hint((delta > 0 ? '+' : '−') + step + ' с');
        break;
      }
      case 'ArrowUp': case 'ArrowDown': changeVolume(volume + (e.code === 'ArrowUp' ? .05 : -.05)); break;
      case 'Home': seek(0); break;
      case 'End': seek(duration); break;
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();
  };
  const buffered = (v: HTMLVideoElement) => {
    let end = 0;
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= v.currentTime + 0.1 && v.buffered.end(i) >= v.currentTime) end = v.buffered.end(i);
    }
    setBuffer(end);
  };
  const metric = (n: number) => (duration ? clamp(n / duration) * 100 : 0) + '%';
  return (
    <div ref={root} className={`shv ${className}`} role="group" aria-label={name} data-idle={hidden || undefined}
      data-full={full || undefined} data-menu={menu || undefined} style={{ '--ratio': aspect } as CSSProperties}
      onKeyDown={onKey} onFocus={wake} onPointerMove={wake} onPointerLeave={() => { if (playing) setIdle(true); }}
      onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setMenu(false); }}>
      <video ref={media} src={src} playsInline preload="metadata" aria-label={name}
        onLoadedMetadata={({ currentTarget: v }) => {
          if (v.videoWidth && v.videoHeight) setAspect(v.videoWidth / v.videoHeight);
          setError(false);
        }}
        onDurationChange={({ currentTarget: v }) => setDuration(Number.isFinite(v.duration) ? v.duration : 0)}
        onProgress={({ currentTarget: v }) => buffered(v)}
        onTimeUpdate={({ currentTarget: v }) => { setPosition(v.currentTime); buffered(v); }}
        onVolumeChange={({ currentTarget: v }) => setVolume(v.muted ? 0 : v.volume)}
        onPlay={({ currentTarget: v }) => {
          if (current !== v) current?.pause();
          current = v;
          setEnded(false); setPlaying(true); wake();
        }}
        onPlaying={() => setWaiting(false)} onCanPlay={() => setWaiting(false)}
        onWaiting={(e) => { if (!e.currentTarget.paused) setWaiting(true); }}
        onPause={() => { setPlaying(false); setWaiting(false); setIdle(false); }}
        onEnded={() => { setEnded(true); setPlaying(false); }}
        onError={() => { setError(true); setWaiting(false); setPlaying(false); }}
      />
      {error ? (
        <div className="shv-error" role="alert">
          <span>Не удалось воспроизвести видео</span>
          <div>
            <button type="button" data-no-press onClick={() => { setError(false); media.current!.load(); toggle(); }}>Повторить</button>
            <a href={src} download={name} onClick={downloadOnClick(src, name)}>Скачать</a>
          </div>
        </div>
      ) : (
        <>
          <button type="button" className="shv-surface" aria-label={action} data-no-press
            onClick={(e) => {
              if (menu) { setMenu(false); return; }
              if (e.detail > 1) return;
              resumeOnExpand.current = !media.current!.paused;
              toggle();
            }}
            onDoubleClick={() => {
              if (resumeOnExpand.current && media.current!.paused) toggle();
              void fullscreen();
            }}>
            {waiting ? <span className="shv-spin" role="status" aria-label="Загрузка видео" />
              : !playing && <span className="shv-center">{ended ? <RotateCcw size={26} /> : <Play fill="currentColor" size={26} />}</span>}
          </button>
          {full && <div className="shv-heading"><img src="/logo-shar-120.png" width={24} height={24} alt="Шар" /><span>{name}</span></div>}
          {(feedback || pip) && <span className="shv-feedback" role="status">{feedback || 'Видео в отдельном окне'}</span>}
          <div className="shv-controls">
            <div className="shv-seek" style={{ '--played': metric(position), '--loaded': metric(buffer) } as CSSProperties}>
              <div className="shv-track"><i /><b /></div>
              <input aria-label="Позиция видео" aria-valuetext={time(position) + ' из ' + time(duration)} type="range"
                min={0} max={duration || 1} step={0.1} value={position} disabled={!duration}
                onChange={(e) => seek(e.target.valueAsNumber)}
                onPointerMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); setPreview(clamp((e.clientX - r.left) / r.width)); }}
                onPointerLeave={() => setPreview(null)} onPointerCancel={() => setPreview(null)} />
              {preview !== null && !!duration && <span className="shv-tip" style={{ left: `clamp(34px, ${preview * 100}%, 100% - 34px)` }}>{time(preview * duration)}</span>}
            </div>
            <div className="shv-row">
              <button type="button" data-no-press aria-label={action} title={action + ' (K)'} onClick={toggle}>
                {ended ? <RotateCcw /> : playing ? <Pause fill="currentColor" /> : <Play fill="currentColor" />}
              </button>
              <div className="shv-volume">
                <button type="button" data-no-press onClick={mute} title={sound + ' (M)'} aria-label={sound}>
                  {!volume ? <VolumeX /> : volume < .5 ? <Volume1 /> : <Volume2 />}
                </button>
                <input type="range" min="0" max="1" step=".05" value={volume} aria-label="Громкость" aria-valuetext={Math.round(volume * 100) + '%'}
                  onChange={(e) => changeVolume(e.target.valueAsNumber)} />
              </div>
              <span className="shv-time">{time(position)}<span> / {time(duration)}</span></span>
              <div className="shv-speed">
                <button ref={speedButton} type="button" data-no-press aria-label={`Скорость ${rate}×`} aria-expanded={menu}
                  title="Скорость воспроизведения" onClick={() => setMenu(!menu)}>{rate}×</button>
                {menu && <div className="shv-rates" role="group" aria-label="Скорость воспроизведения">
                  {rates.map((n) => <button key={n} type="button" data-no-press aria-pressed={n === rate} onClick={() => {
                    media.current!.playbackRate = n; setRate(n); setMenu(false); speedButton.current?.focus({ preventScroll: true }); wake();
                  }}>{n}×</button>)}
                </div>}
              </div>
              {document.pictureInPictureEnabled && <button className="shv-pip" type="button" data-no-press onClick={() => void picture()}
                aria-label={pip ? 'Вернуть видео' : 'Картинка в картинке'} title={pip ? 'Вернуть видео' : 'Картинка в картинке'} aria-pressed={pip}>
                <PictureInPicture2 />
              </button>}
              <button type="button" data-no-press onClick={() => void fullscreen()} aria-label={expand} title={expand + ' (F)'}>
                {full ? <Minimize /> : <Maximize />}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
