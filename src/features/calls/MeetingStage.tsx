import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { Maximize2, MicOff, Minimize2, MonitorUp } from 'lucide-react';
import { Avatar } from '@/shared/ui/Avatar';
import type { MeetingCursor, MeetingParticipant } from './meetingApi';
import { sendMeetingCursor, useMeetingStore } from './meetingStore';

/** Сколько живёт курсор зрителя без движения (мс), прежде чем исчезнуть с экрана. */
const CURSOR_TTL_MS = 4000;
const CURSOR_COLORS = ['#ff6b6b', '#ffa94d', '#ffd43b', '#51cf66', '#22b8cf', '#4dabf7', '#9775fa', '#f783ac'];

function cursorColor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) | 0;
  return CURSOR_COLORS[Math.abs(hash) % CURSOR_COLORS.length];
}

export function MeetingClock({ connected }: { connected: boolean }) {
  const started = useRef<number | null>(null);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!connected && started.current === null) return;
    const start = started.current ?? Date.now();
    started.current = start;
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [connected]);
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    <time className="mcall-clock" aria-label="Длительность участия во встрече" role="timer">
      {seconds >= 3600 && `${Math.floor(seconds / 3600)}:`}{pad(Math.floor(seconds / 60) % 60)}:{pad(seconds % 60)}
    </time>
  );
}

function useSpeakerLevels(sample: () => Record<string, number>, enabled: boolean): Record<string, number> {
  const [levels, setLevels] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!enabled) { setLevels({}); return undefined; }
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      const raw = sample();
      setLevels((prev) => {
        const next: Record<string, number> = {};
        const ids = new Set([...Object.keys(prev), ...Object.keys(raw)]);
        let changed = false;
        for (const id of ids) {
          const target = raw[id] ?? 0;
          const before = prev[id] ?? 0;
          // Быстро подхватываем голос, плавно отпускаем между словами — волны не дёргаются.
          const level = target > before ? target : Math.max(0, before * 0.74 - 0.025);
          const value = level > 0.1 ? Math.min(1, level) : 0;
          if (value > 0) next[id] = value;
          if (Math.abs(value - before) > 0.012) changed = true;
        }
        return changed ? next : prev;
      });
    }, 90);
    return () => window.clearInterval(timer);
  }, [sample, enabled]);
  return levels;
}

function SharedScreen({ stream, label, expanded, onToggle, cursors, screenOwnerId, canPoint, personName }: {
  stream?: MediaStream | null;
  label: string;
  expanded: boolean;
  onToggle: () => void;
  /** Курсоры зрителей на этом экране (координаты — доли кадра 0..1). */
  cursors: MeetingCursor[];
  screenOwnerId: string;
  /** Свой экран показывает настоящий курсор — курсором зрителя водит тот, кто смотрит. */
  canPoint: boolean;
  personName: (id: string) => string;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState<MediaStream | null>(null);
  const [content, setContent] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element || !stream) return;
    element.srcObject = stream;
    void element.play().catch(() => undefined);
    return () => { element.srcObject = null; };
  }, [stream]);

  // object-fit: contain — кадр вписан в контейнер с полями. Курсоры и отправка
  // координат считаются по реальному прямоугольнику кадра, поэтому у всех
  // участников (с любым размером окна) курсор ложится в ту же точку экрана.
  const measure = useCallback(() => {
    const wrap = wrapRef.current;
    const video = ref.current;
    if (!wrap || !video || !video.videoWidth || !video.videoHeight) { setContent(null); return; }
    const wr = wrap.getBoundingClientRect();
    const vr = video.getBoundingClientRect();
    const scale = Math.min(vr.width / video.videoWidth, vr.height / video.videoHeight);
    const width = video.videoWidth * scale;
    const height = video.videoHeight * scale;
    const left = vr.left - wr.left + (vr.width - width) / 2;
    const top = vr.top - wr.top + (vr.height - height) / 2;
    setContent((prev) => (
      prev
      && Math.abs(prev.left - left) < 0.5
      && Math.abs(prev.top - top) < 0.5
      && Math.abs(prev.width - width) < 0.5
      && Math.abs(prev.height - height) < 0.5
        ? prev
        : { left, top, width, height }
    ));
  }, []);

  useEffect(() => {
    measure();
    const wrap = wrapRef.current;
    if (!wrap) return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(wrap);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [measure, stream, ready]);

  const point = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canPoint || !stream || !content || !content.width || !content.height) return;
    const wrap = wrapRef.current;
    if (!wrap) return;
    const wr = wrap.getBoundingClientRect();
    const x = (event.clientX - wr.left - content.left) / content.width;
    const y = (event.clientY - wr.top - content.top) / content.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    sendMeetingCursor(screenOwnerId, x, y);
  };

  const action = expanded ? 'Показать участников' : 'Развернуть демонстрацию';
  return (
    <div
      ref={wrapRef}
      className="mcall-presentation"
      data-pointing={canPoint && stream ? 'true' : undefined}
      onPointerMove={point}
    >
      <video
        ref={ref}
        autoPlay
        playsInline
        muted
        onLoadedMetadata={measure}
        onPlaying={() => { setReady(stream ?? null); measure(); }}
        onDoubleClick={onToggle}
      />
      {(!stream || ready !== stream) && <span role="status">Подключаем экран…</span>}
      {content && cursors.map((cursor) => (
        <span
          key={cursor.participantId}
          className="mcall-cursor"
          aria-hidden="true"
          style={{
            left: content.left + cursor.x * content.width,
            top: content.top + cursor.y * content.height,
            '--cursor-tone': cursorColor(cursor.participantId),
          } as CSSProperties}
        >
          <svg width="20" height="20" viewBox="0 0 20 20">
            <path d="M3 2.2 16.2 8.4l-5.4 1.5L8.2 15.2 3 2.2Z" fill="currentColor" stroke="#fff" strokeWidth="1.5" strokeLinejoin="round" />
          </svg>
          <span>{personName(cursor.participantId)}</span>
        </span>
      ))}
      <span className="mcall-tile-label"><MonitorUp size={15} aria-hidden="true" /><span>{label}</span></span>
      <button type="button" aria-label={action} aria-pressed={expanded} title={expanded ? 'Показать участников (Esc)' : action} onClick={onToggle}>
        {expanded ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
      </button>
    </div>
  );
}

export function MeetingStage({ people, selfId, micOn, screenOn, screenStream, video, speakerLevels, dialogOpen }: {
  people: MeetingParticipant[];
  selfId: string;
  micOn: boolean;
  screenOn: boolean;
  screenStream: MediaStream | null;
  video: Record<string, MediaStream>;
  speakerLevels: () => Record<string, number>;
  dialogOpen: boolean;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const cursorMap = useMeetingStore((s) => s.cursors);
  const [now, setNow] = useState(() => Date.now());
  const levels = useSpeakerLevels(speakerLevels, people.length > 1);
  const shares = people.filter((p) => p.id === selfId ? screenOn : p.screenOn);
  const presenter = shares.find((p) => p.id === selected) ?? shares[0];
  const presenterId = presenter?.id;
  useEffect(() => {
    if (!presenterId) { setExpanded(false); setSelected(null); }
  }, [presenterId]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!expanded || dialogOpen) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); setExpanded(false); }
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [expanded, dialogOpen]);

  const presentIds = new Set(people.map((p) => p.id));
  const activeCursors = presenter
    ? Object.values(cursorMap).filter((cursor) => cursor.screenId === presenter.id
      && cursor.participantId !== selfId
      && now - cursor.at < CURSOR_TTL_MS
      && presentIds.has(cursor.participantId))
    : [];
  const personName = (id: string) => people.find((person) => person.id === id)?.name || 'Участник';

  return (
    <main className="mcall-stage" data-sharing={!!presenter || undefined} data-expanded={!!presenter && expanded || undefined}>
      {presenter && (
        <SharedScreen key={presenter.id}
          stream={presenter.id === selfId ? screenStream : video[presenter.id]}
          label={presenter.id === selfId ? 'Вы показываете экран' : `Экран · ${presenter.name}`}
          expanded={expanded} onToggle={() => setExpanded((v) => !v)}
          cursors={activeCursors}
          screenOwnerId={presenter.id}
          canPoint={presenter.id !== selfId}
          personName={personName} />
      )}
      <div className="mcall-tiles" aria-label="Участники" role="list" data-count={Math.min(people.length, 7)}>
        {people.map((p) => {
          const self = p.id === selfId;
          const level = self ? 0 : Math.min(1, levels[p.id] ?? 0);
          const speaking = level > 0.12;
          const sharing = self ? screenOn : p.screenOn;
          return (
            <div className="mcall-tile" role="listitem" key={p.id} data-speaking={speaking || undefined}
              style={{
                '--speaking-level': level.toFixed(2),
                '--speaking-ring': `${(5 + level * 21).toFixed(1)}px`,
                '--speaking-glow': `${(14 + level * 46).toFixed(1)}px`,
              } as CSSProperties}>
              <div className="mcall-person">
                <div className="mcall-portrait">
                  <span className="mcall-aura" aria-hidden="true" />
                  <Avatar name={p.name} seed={p.id} person size={72} />
                  {self && !micOn && <span className="mcall-muted" aria-label="Микрофон выключен"><MicOff size={14} /></span>}
                </div>
                <b title={p.name}>{p.name}{self && ' · вы'}</b>
                {sharing && presenterId !== p.id
                  ? <button type="button" className="mcall-switch-screen" onClick={() => setSelected(p.id)}>Показать экран</button>
                  : <span>{sharing ? 'Показывает экран' : speaking ? 'Говорит' : self ? micOn ? 'Микрофон включён' : 'Микрофон выключен' : p.guest ? 'Гость' : 'Участник'}</span>}
              </div>
            </div>
          );
        })}
      </div>
    </main>
  );
}
