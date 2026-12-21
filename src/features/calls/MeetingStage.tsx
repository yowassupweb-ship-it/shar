import { useEffect, useRef, useState, type RefObject } from 'react';
import { Maximize2, MicOff, Minimize2, MonitorUp } from 'lucide-react';
import { Avatar } from '@/shared/ui/Avatar';
import type { MeetingParticipant } from './meetingApi';
import type { MeetingConnection } from './meetingRoom';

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

function useSpeakers(connection: RefObject<MeetingConnection | null>, enabled: boolean) {
  const [active, setActive] = useState<string[]>([]);
  useEffect(() => {
    if (!enabled) return;
    const last = new Map<string, number>();
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      const now = performance.now();
      for (const id of connection.current?.speakingPeers() ?? []) last.set(id, now);
      for (const [id, at] of last) if (now - at > 540) last.delete(id);
      // Небольшая пауза между словами не гасит подсветку и не переставляет плитки.
      setActive((prev) => prev.length === last.size && prev.every((id) => last.has(id)) ? prev : [...last.keys()]);
    }, 140);
    return () => window.clearInterval(timer);
  }, [connection, enabled]);
  return active;
}

function SharedScreen({ stream, label, expanded, onToggle }: {
  stream?: MediaStream | null; label: string; expanded: boolean; onToggle: () => void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState<MediaStream | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element || !stream) return;
    element.srcObject = stream;
    void element.play().catch(() => undefined);
    return () => { element.srcObject = null; };
  }, [stream]);
  const action = expanded ? 'Показать участников' : 'Развернуть демонстрацию';
  return (
    <div className="mcall-presentation">
      <video ref={ref} autoPlay playsInline muted onPlaying={() => setReady(stream ?? null)} onDoubleClick={onToggle} />
      {(!stream || ready !== stream) && <span role="status">Подключаем экран…</span>}
      <span className="mcall-tile-label"><MonitorUp size={15} aria-hidden="true" /><span>{label}</span></span>
      <button type="button" aria-label={action} aria-pressed={expanded} title={expanded ? 'Показать участников (Esc)' : action} onClick={onToggle}>
        {expanded ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
      </button>
    </div>
  );
}

export function MeetingStage({ people, selfId, micOn, screenOn, screenStream, video, connection, dialogOpen }: {
  people: MeetingParticipant[];
  selfId: string;
  micOn: boolean;
  screenOn: boolean;
  screenStream: MediaStream | null;
  video: Record<string, MediaStream>;
  connection: RefObject<MeetingConnection | null>;
  dialogOpen: boolean;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const speakers = useSpeakers(connection, people.length > 1);
  const shares = people.filter((p) => p.id === selfId ? screenOn : p.screenOn);
  const presenter = shares.find((p) => p.id === selected) ?? shares[0];
  const presenterId = presenter?.id;
  useEffect(() => {
    if (!presenterId) { setExpanded(false); setSelected(null); }
  }, [presenterId]);
  useEffect(() => {
    if (!expanded || dialogOpen) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); setExpanded(false); }
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [expanded, dialogOpen]);

  return (
    <main className="mcall-stage" data-sharing={!!presenter || undefined} data-expanded={!!presenter && expanded || undefined}>
      {presenter && (
        <SharedScreen key={presenter.id}
          stream={presenter.id === selfId ? screenStream : video[presenter.id]}
          label={presenter.id === selfId ? 'Вы показываете экран' : `Экран · ${presenter.name}`}
          expanded={expanded} onToggle={() => setExpanded((v) => !v)} />
      )}
      <div className="mcall-tiles" aria-label="Участники" role="list" data-count={Math.min(people.length, 7)}>
        {people.map((p) => {
          const self = p.id === selfId;
          const speaking = !self && speakers.includes(p.id);
          const sharing = self ? screenOn : p.screenOn;
          return (
            <div className="mcall-tile" role="listitem" key={p.id} data-speaking={speaking || undefined}>
              <div className="mcall-person">
                <div className="mcall-portrait">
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
