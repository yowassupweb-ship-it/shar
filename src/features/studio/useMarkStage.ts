import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { StudioMark } from './api';

const MIN_AREA = 0.012;
const clamp = (v: number) => Math.min(1, Math.max(0, v));

type Drag = { x0: number; y0: number; x1: number; y1: number };

/**
 * Общая механика разметки: точка или рамка на изображении. Координаты хранятся
 * долями — метка не зависит от того, как картинка растянута на экране.
 */
export function useMarkStage(initial: StudioMark[]) {
  const [marks, setMarks] = useState<StudioMark[]>(() => initial.map((m, i) => ({ ...m, n: i + 1 })));
  const [drag, setDrag] = useState<Drag | null>(null);
  const [active, setActive] = useState<number | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const dragRef = useRef<Drag | null>(null);

  const point = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rect = stage.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: clamp((e.clientX - rect.left) / rect.width), y: clamp((e.clientY - rect.top) / rect.height) };
  };

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = point(e);
    start.current = p;
    const next = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    dragRef.current = next;
    setDrag(next);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    const p = point(e);
    const cur = dragRef.current;
    if (!cur) return;
    const next = { ...cur, x1: p.x, y1: p.y };
    dragRef.current = next;
    setDrag(next);
  };

  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    const origin = start.current;
    start.current = null;
    const d = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (!origin || !d) return;
    const p = point(e);
    const x = Math.min(origin.x, p.x);
    const y = Math.min(origin.y, p.y);
    const w = Math.abs(p.x - origin.x);
    const h = Math.abs(p.y - origin.y);
    const area = w >= MIN_AREA && h >= MIN_AREA;
    const index = marks.length;
    const next: StudioMark = area
      ? { n: index + 1, x, y, w, h, note: '' }
      : { n: index + 1, x: origin.x, y: origin.y, note: '' };
    setMarks((cur) => [...cur, next]);
    setActive(index);
  };

  const cancelDrag = () => {
    start.current = null;
    dragRef.current = null;
    setDrag(null);
  };

  const remove = (index: number) => {
    setMarks((cur) => cur.map((m, i) => ({ ...m, n: i + 1 })).filter((_, i) => i !== index));
    setActive((cur) => (cur === null ? null : cur === index ? null : cur > index ? cur - 1 : cur));
  };

  const note = (index: number, value: string) =>
    setMarks((cur) => cur.map((m, i) => (i === index ? { ...m, note: value } : m)));

  return { marks, setMarks, drag, active, setActive, stage, down, move, up, cancelDrag, remove, note };
}
