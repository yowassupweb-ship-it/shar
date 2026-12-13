import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { type BoardEdge, type BoardNode, type BoardView } from './board';
import { edgePoints, isLinkSource, linkCurve, outputPoint, worldPoint, zoomBetween, type LinkSource, type LinkTarget, type Point } from './boardGeometry';

const GRID = 24;
const DRAG_THRESHOLD = 4;
const INTERACTIVE = 'button,input,textarea,select,a,[contenteditable="true"],[data-no-drag]';
const OWN_SCROLL = 'textarea,select,.nst-note-text,.nst-note-list,.nst-result-versions,.nst-panel,.nst-sidechat,.nst-error-message';

type Pan = { type: 'pan'; id: number; start: Point; view: BoardView };
type Pinch = { type: 'pinch'; ids: [number, number]; origin: Point; distance: number; view: BoardView; bounds: DOMRect };
type Drag = { type: 'drag'; id: number; start: Point; node: BoardNode; zoom: number; preview: (offset: Point) => void; moved: boolean };
type Wire = { type: 'wire'; id: number; start: Point; node: BoardNode & LinkSource; bounds: DOMRect; moved: boolean };
type Gesture = Pan | Pinch | Drag | Wire;

interface Options {
  canvas: RefObject<HTMLDivElement | null>;
  world: RefObject<HTMLDivElement | null>;
  grid: RefObject<HTMLDivElement | null>;
  wires: RefObject<SVGGElement | null>;
  draftWire: RefObject<SVGPathElement | null>;
  onViewEnd: (view: BoardView) => void;
  onNodeMove: (id: string, point: Point) => void;
  onLink: (source: LinkSource, target: LinkTarget) => void;
}

const point = (event: Pick<PointerEvent, 'clientX' | 'clientY'>): Point => ({ x: event.clientX, y: event.clientY });
const offset = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y });
const center = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function makeDragPreview(node: BoardNode, element: HTMLElement, layer: SVGGElement, nodes: ReadonlyMap<string, BoardNode>, edges: BoardEdge[]) {
  const paths = edges.flatMap((edge) => {
    if (edge.from !== node.id && edge.to !== node.id) return [];
    const points = edgePoints(edge, nodes.get(edge.from), nodes.get(edge.to));
    const group = layer.querySelector<SVGGElement>(`[data-edge-id="${CSS.escape(edge.id)}"]`);
    if (!points || !group) return [];
    return [{ ...points, moving: edge.from === node.id ? 'start' as const : 'end' as const,
      curves: group.querySelectorAll<SVGPathElement>('[data-edge-curve]'), remove: group.querySelector<SVGGElement>('.nst-edge-del') }];
  });
  return ({ x, y }: Point) => {
    const moved = x !== 0 || y !== 0;
    element.style.transform = moved ? `translate3d(${x}px, ${y}px, 0)` : '';
    for (const { start, end, moving, curves, remove } of paths) {
      const curve = moving === 'start'
        ? linkCurve({ x: start.x + x, y: start.y + y }, end)
        : linkCurve(start, { x: end.x + x, y: end.y + y });
      for (const path of curves) path.setAttribute('d', curve);
      if (remove) remove.style.visibility = moved ? 'hidden' : '';
    }
  };
}

/** Во время жеста меняются только transform холста или положение узла и его связи. React получает итог. */
export function useCanvasInteractions({ canvas, world, grid, wires, draftWire, onViewEnd, onNodeMove, onLink }: Options) {
  const viewRef = useRef<BoardView>({ x: 0, y: 0, zoom: 1 });
  const session = useRef<Gesture | null>(null);
  const touches = useRef(new Map<number, Point>());
  const pendingPaint = useRef<(() => void) | null>(null);
  const frame = useRef(0);
  const wheelTimer = useRef(0);

  const paintView = useCallback(() => {
    const { x, y, zoom } = viewRef.current;
    if (world.current) world.current.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${zoom})`;
    if (wires.current) {
      wires.current.setAttribute('transform', `translate(${x} ${y}) scale(${zoom})`);
      if (wires.current.style.getPropertyValue('--nst-inverse-zoom') !== String(1 / zoom)) {
        wires.current.style.setProperty('--nst-inverse-zoom', String(1 / zoom));
      }
    }
    if (grid.current) grid.current.style.transform = `translate3d(${x % GRID}px, ${y % GRID}px, 0)`;
  }, [world, grid, wires]);

  const schedulePaint = useCallback((paint: () => void) => {
    pendingPaint.current = paint;
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const paint = pendingPaint.current;
      pendingPaint.current = null;
      paint?.();
    });
  }, []);

  const discardPaint = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    pendingPaint.current = null;
  }, []);

  const setView = useCallback((view: BoardView, keep = true) => {
    window.clearTimeout(wheelTimer.current);
    discardPaint();
    viewRef.current = view;
    paintView();
    if (keep) onViewEnd(view);
  }, [discardPaint, paintView, onViewEnd]);

  const stopGesture = useCallback(() => {
    const current = session.current;
    session.current = null;
    touches.current.clear();
    discardPaint();
    if (current?.type === 'drag') current.preview({ x: 0, y: 0 });
    if (draftWire.current) draftWire.current.style.display = 'none';
    canvas.current?.removeAttribute('data-gesture');
    if (current?.type === 'pan' || current?.type === 'pinch') setView(viewRef.current);
    else paintView();
  }, [canvas, discardPaint, draftWire, paintView, setView]);

  const capture = useCallback((id: number) => {
    const element = canvas.current;
    try { element?.setPointerCapture(id); } catch { /* Указатель мог уже уйти. */ }
  }, [canvas]);

  const trackTouch = useCallback((event: ReactPointerEvent<HTMLDivElement>): boolean => {
    if (event.pointerType !== 'touch') return false;
    const target = event.target as Element;
    if (target.closest('[data-canvas-ui]') || (!touches.current.size && target.closest(INTERACTIVE))) return false;
    touches.current.set(event.pointerId, point(event));
    if (touches.current.size !== 2 || session.current?.type === 'wire') return false;
    const entries = Array.from(touches.current.entries());
    const [[first, a], [second, b]] = entries;
    const bounds = event.currentTarget.getBoundingClientRect();
    const previous = session.current;
    if (previous?.type === 'drag') previous.preview({ x: 0, y: 0 });
    discardPaint();
    window.clearTimeout(wheelTimer.current);
    paintView();
    session.current = { type: 'pinch', ids: [first, second], origin: offset(center(a, b), { x: bounds.left, y: bounds.top }),
      distance: Math.max(distance(a, b), 1), view: viewRef.current, bounds };
    event.currentTarget.dataset.gesture = 'pinch';
    capture(first);
    capture(second);
    return true;
  }, [capture, discardPaint, paintView]);

  const beginPan = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (session.current) return;
    window.clearTimeout(wheelTimer.current);
    session.current = { type: 'pan', id: event.pointerId, start: point(event), view: viewRef.current };
    event.currentTarget.dataset.gesture = 'pan';
    capture(event.pointerId);
  }, [capture]);

  const beginDrag = useCallback((event: ReactPointerEvent, node: BoardNode, nodes: ReadonlyMap<string, BoardNode>, edges: BoardEdge[]) => {
    if (session.current || event.button !== 0 || (event.target as Element).closest(INTERACTIVE)) return false;
    const element = event.currentTarget.closest<HTMLElement>('[data-studio-node]');
    const stage = wires.current;
    if (!element || !stage) return false;
    session.current = { type: 'drag', id: event.pointerId, start: point(event), node, zoom: viewRef.current.zoom,
      preview: makeDragPreview(node, element, stage, nodes, edges), moved: false };
    capture(event.pointerId);
    return true;
  }, [capture, wires]);

  const beginWire = useCallback((event: ReactPointerEvent, node: BoardNode) => {
    if (session.current || event.button !== 0 || !isLinkSource(node) || !canvas.current) return;
    session.current = { type: 'wire', id: event.pointerId, start: point(event), node, bounds: canvas.current.getBoundingClientRect(), moved: false };
  }, [canvas]);

  useEffect(() => {
    function move(event: PointerEvent) {
      const current = session.current;
      if (!current) return;
      const cursor = point(event);
      if (touches.current.has(event.pointerId)) touches.current.set(event.pointerId, cursor);
      if (current.type === 'pinch') {
        const [a, b] = current.ids.map((id) => touches.current.get(id));
        if (!a || !b) return;
        const origin = offset(center(a, b), { x: current.bounds.left, y: current.bounds.top });
        viewRef.current = zoomBetween(current.view, current.view.zoom * distance(a, b) / current.distance, current.origin, origin);
        schedulePaint(paintView);
        return;
      }
      if (current.id !== event.pointerId) return;
      const delta = offset(cursor, current.start);
      if (current.type === 'pan') {
        viewRef.current = { ...current.view, x: current.view.x + delta.x, y: current.view.y + delta.y };
        schedulePaint(paintView);
        return;
      }
      if (!current.moved && Math.hypot(delta.x, delta.y) < DRAG_THRESHOLD) return;
      current.moved = true;
      if (current.type === 'drag') {
        schedulePaint(() => current.preview({ x: delta.x / current.zoom, y: delta.y / current.zoom }));
      } else {
        const end = worldPoint(viewRef.current, offset(cursor, { x: current.bounds.left, y: current.bounds.top }));
        schedulePaint(() => {
          if (!draftWire.current) return;
          draftWire.current.style.display = '';
          draftWire.current.setAttribute('d', linkCurve(outputPoint(current.node), end));
        });
      }
    }

    function end(event: PointerEvent) {
      touches.current.delete(event.pointerId);
      const current = session.current;
      if (!current) return;
      if (current.type === 'pinch') {
        if (!current.ids.includes(event.pointerId)) return;
        const nextId = current.ids.find((id) => touches.current.has(id));
        const start = nextId === undefined ? undefined : touches.current.get(nextId);
        if (event.type === 'pointerup' && nextId !== undefined && start) {
          session.current = { type: 'pan', id: nextId, start, view: viewRef.current };
          return;
        }
        stopGesture();
        return;
      }
      if (current.id !== event.pointerId) return;
      stopGesture();
      if (event.type !== 'pointerup' || current.type === 'pan' || !current.moved) return;
      const cursor = point(event);
      if (current.type === 'drag') {
        const delta = offset(cursor, current.start);
        onNodeMove(current.node.id, { x: current.node.x + delta.x / current.zoom, y: current.node.y + delta.y / current.zoom });
      } else {
        const target = document.elementFromPoint(cursor.x, cursor.y)?.closest<HTMLElement>('[data-input-node]');
        const port = target?.dataset.inputPort;
        if (target?.dataset.inputNode && (port === 'prompt' || port === 'image')) onLink(current.node, { id: target.dataset.inputNode, port });
      }
    }

    const element = canvas.current;
    function wheel(event: WheelEvent) {
      if (element?.hasAttribute('data-list') || (event.target as Element).closest(OWN_SCROLL)) return;
      if (!event.cancelable || session.current) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? (element?.clientHeight || 400) : 1;
      const dx = event.deltaX * unit;
      const dy = event.deltaY * unit;
      if (event.ctrlKey || event.metaKey) {
        const rect = element?.getBoundingClientRect();
        if (!rect) return;
        const anchor = offset(point(event), { x: rect.left, y: rect.top });
        viewRef.current = zoomBetween(viewRef.current, viewRef.current.zoom * Math.exp(-dy * 0.0015), anchor);
      } else {
        const current = viewRef.current;
        viewRef.current = event.shiftKey && !dx
          ? { ...current, x: current.x - dy }
          : { ...current, x: current.x - dx, y: current.y - dy };
      }
      schedulePaint(paintView);
      window.clearTimeout(wheelTimer.current);
      wheelTimer.current = window.setTimeout(() => onViewEnd(viewRef.current), 170);
    }

    const lostCapture = (event: PointerEvent) => { if (event.target === element) end(event); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    window.addEventListener('blur', stopGesture);
    element?.addEventListener('wheel', wheel, { passive: false });
    element?.addEventListener('lostpointercapture', lostCapture);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      window.removeEventListener('blur', stopGesture);
      element?.removeEventListener('wheel', wheel);
      element?.removeEventListener('lostpointercapture', lostCapture);
    };
  }, [canvas, draftWire, onLink, onNodeMove, onViewEnd, paintView, schedulePaint, stopGesture]);

  useEffect(() => () => {
    window.clearTimeout(wheelTimer.current);
    discardPaint();
  }, [discardPaint]);

  return { viewRef, setView, trackTouch, beginPan, beginDrag, beginWire, stopGesture };
}
