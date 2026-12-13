import { useMemo, useRef, useState } from 'react';
import { Sheet } from '@/shared/ui/overlay';
import type { StudioRunBlock } from './api';
import './compareVersions.css';

/**
 * Сравнение версий изображения: две версии рядом или наложением со «шторкой».
 * Родитель передаёт историю запусков (от самой старой к новой), id текущей
 * версии и колбэки: onPick — сделать версию текущей (родитель закроет лист),
 * onClose — закрыть без выбора.
 */

export interface CompareVersionsProps {
  runs: StudioRunBlock[];
  activeId: string;
  onPick: (id: string) => void;
  onClose: () => void;
}

type Mode = 'side' | 'curtain';
type Side = 'left' | 'right';

const SIDE_LABEL: Record<Side, string> = { left: 'Слева', right: 'Справа' };

/** Короткая подпись запуска для выпадающего списка. */
function optionLabel(run: StudioRunBlock, index: number): string {
  const num = index + 1;
  const name = (run.image?.name || run.prompt || '').trim().replace(/\s+/g, ' ');
  const short = name.length > 44 ? `${name.slice(0, 44)}…` : name;
  const tail = run.image ? '' : ` · ${statusText(run)}`;
  return `Версия ${num}${short ? ` — ${short}` : ''}${tail}`;
}

/** Человекочитаемое состояние запуска без картинки. */
function statusText(run: StudioRunBlock): string {
  if (run.status === 'working') return 'Рисуется…';
  if (run.status === 'failed') return run.error ? `Ошибка: ${run.error}` : 'Ошибка';
  if (!run.image) return 'Без картинки';
  return '';
}

/** Детерминированное «ДД.ММ.ГГГГ, ЧЧ:ММ» из ISO-строки, без locale и Date. */
function fmtTime(iso: string | null | undefined): string {
  if (!iso || !Number.isFinite(Date.parse(iso))) return '';
  return new Date(iso).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function initialPair(runs: StudioRunBlock[], activeId: string) {
  const available = runs.filter((run) => run.image?.url);
  const index = available.findIndex((run) => run.id === activeId);
  const selected = index < 0 ? available.length - 1 : index;
  return { left: available[selected]?.id || '', right: available[selected > 0 ? selected - 1 : 1]?.id || '' };
}

function Artwork({ run, index }: { run: StudioRunBlock; index: number }) {
  const img = run.image;
  if (img?.url) {
    return <img src={img.url} alt={img.name || `Версия ${index + 1}`} draggable={false} />;
  }
  return (
    <span className="nst-compare-noart" data-status={run.status}>
      {statusText(run)}
    </span>
  );
}

interface PickerProps {
  side: Side;
  value: string;
  otherId: string;
  runs: StudioRunBlock[];
  activeId: string;
  onChange: (id: string) => void;
  onPick: (id: string) => void;
}

function Picker({ side, value, otherId, runs, activeId, onChange, onPick }: PickerProps) {
  const index = runs.findIndex((r) => r.id === value);
  const pick = index >= 0 ? runs[index] : undefined;
  const isActive = Boolean(value) && value === activeId;
  const selectable = runs.some((r) => r.image?.url && r.id !== otherId && r.id !== value);
  return (
    <div className="nst-compare-pick">
      <div className="nst-compare-pick-top">
        <b>{SIDE_LABEL[side]}</b>
        <button
          type="button"
          className="nst-compare-current"
          disabled={!pick?.image?.url || isActive}
          onClick={() => value && onPick(value)}
        >
          {isActive ? 'Текущая' : 'Сделать текущей'}
        </button>
      </div>
      <select
        className="nst-compare-select"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={!selectable}
        aria-label={`Версия: ${SIDE_LABEL[side].toLowerCase()}`}
      >
        {!value && <option value="" disabled>Выбрать версию</option>}
        {runs.map((run, i) => (
          <option key={run.id} value={run.id} disabled={!run.image?.url || run.id === otherId}>
            {optionLabel(run, i)}
          </option>
        ))}
      </select>
      {pick && (
        <div className="nst-compare-meta" data-status={pick.status}>
          {fmtTime(pick.createdAt) && <span>{fmtTime(pick.createdAt)}</span>}
          {pick.image ? <span>{pick.image.name}</span> : <span>{statusText(pick)}</span>}
        </div>
      )}
    </div>
  );
}

export default function CompareVersions({ runs, activeId, onPick, onClose }: CompareVersionsProps) {
  const [mode, setMode] = useState<Mode>('side');
  const initial = useMemo(() => initialPair(runs, activeId), [runs, activeId]);
  const [leftId, setLeftId] = useState<string>(initial.left);
  const [rightId, setRightId] = useState<string>(initial.right);
  const [pos, setPos] = useState(50);
  const curtainRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);

  const leftIndex = runs.findIndex((r) => r.id === leftId);
  const rightIndex = runs.findIndex((r) => r.id === rightId);
  const leftRun = leftIndex >= 0 ? runs[leftIndex] : undefined;
  const rightRun = rightIndex >= 0 ? runs[rightIndex] : undefined;

  const posFromClientX = (clientX: number) => {
    const el = curtainRef.current;
    if (!el) return 50;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 50;
    return Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.isPrimary) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    draggingRef.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setPos(posFromClientX(e.clientX));
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || !e.isPrimary) return;
    setPos(posFromClientX(e.clientX));
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.isPrimary) return;
    draggingRef.current = false;
    try { e.currentTarget.releasePointerCapture?.(e.pointerId); } catch { /* уже отпущен */ }
  };

  const onHandleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const step = e.shiftKey ? 10 : 5;
    let next: number | null = null;
    if (e.key === 'ArrowLeft') next = pos - step;
    else if (e.key === 'ArrowRight') next = pos + step;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = 100;
    if (next === null) return;
    e.preventDefault();
    setPos(Math.max(0, Math.min(100, next)));
  };

  return (
    <Sheet wide title="Сравнить версии" onClose={onClose}>
      <div className="nst-compare">
        <div className="nst-compare-bar">
          <div className="nst-compare-mode" role="group" aria-label="Режим сравнения">
            <button type="button" aria-pressed={mode === 'side'} onClick={() => setMode('side')}>Рядом</button>
            <button type="button" aria-pressed={mode === 'curtain'} onClick={() => setMode('curtain')}>Шторка</button>
          </div>
          <span className="nst-compare-hint">
            {mode === 'curtain'
              ? 'Двигайте шторку мышью, пальцем или стрелками ← →'
              : 'Выберите, какую версию оставить текущей'}
          </span>
        </div>

        <div className="nst-compare-pickers">
          <Picker side="left" value={leftId} otherId={rightId} runs={runs} activeId={activeId} onChange={setLeftId} onPick={onPick} />
          <Picker side="right" value={rightId} otherId={leftId} runs={runs} activeId={activeId} onChange={setRightId} onPick={onPick} />
        </div>

        {runs.length === 0 ? (
          <div className="nst-compare-empty">
            <b>Нет версий</b>
            <span>Нечего сравнивать — пока нет ни одного запуска.</span>
          </div>
        ) : mode === 'side' ? (
          <div className="nst-compare-side">
            <figure className="nst-compare-fig">
              <div className="nst-compare-fig-stage">
                {leftRun && <Artwork run={leftRun} index={leftIndex} />}
                <span className="nst-compare-fig-tag">Слева · Версия {leftIndex + 1}</span>
              </div>
              <figcaption className="nst-compare-fig-cap">
                <b>{leftRun ? (leftRun.image?.name || leftRun.prompt || `Версия ${leftIndex + 1}`) : '—'}</b>
                {leftRun && <span>{fmtTime(leftRun.createdAt) || statusText(leftRun)}</span>}
              </figcaption>
            </figure>
            <figure className="nst-compare-fig">
              <div className="nst-compare-fig-stage">
                {rightRun && <Artwork run={rightRun} index={rightIndex} />}
                <span className="nst-compare-fig-tag">Справа · Версия {rightIndex + 1}</span>
              </div>
              <figcaption className="nst-compare-fig-cap">
                <b>{rightRun ? (rightRun.image?.name || rightRun.prompt || `Версия ${rightIndex + 1}`) : '—'}</b>
                {rightRun && <span>{fmtTime(rightRun.createdAt) || statusText(rightRun)}</span>}
              </figcaption>
            </figure>
          </div>
        ) : (
          <div
            className="nst-compare-curtain"
            ref={curtainRef}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onLostPointerCapture={() => { draggingRef.current = false; }}
          >
            <div className="nst-compare-curtain-base">
              {rightRun && <Artwork run={rightRun} index={rightIndex} />}
            </div>
            <div className="nst-compare-curtain-top" style={{ clipPath: `inset(0 ${100 - pos}% 0 0)` }}>
              {leftRun && <Artwork run={leftRun} index={leftIndex} />}
            </div>
            <div className="nst-compare-curtain-line" style={{ left: `${pos}%` }} aria-hidden="true" />
            <span className="nst-compare-curtain-tag" data-side="left">Слева · Версия {leftIndex + 1}</span>
            <span className="nst-compare-curtain-tag" data-side="right">Справа · Версия {rightIndex + 1}</span>
            <button
              type="button"
              className="nst-compare-curtain-handle"
              style={{ left: `${pos}%` }}
              role="slider"
              aria-label="Положение шторки"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(pos)}
              aria-orientation="horizontal"
              onKeyDown={onHandleKeyDown}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M5.5 4 2.5 8l3 4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M10.5 4 13.5 8l-3 4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </div>
        )}
      </div>
    </Sheet>
  );
}
