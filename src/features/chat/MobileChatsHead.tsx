import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { MenuAnchor } from '@/shared/ui/overlay';

/**
 * Мобильная шапка списка чатов (прототип SHAR-header):
 * капсула поиска со знаком Шара, который при фокусе перетекает в значок лупы,
 * кнопка «…» превращается в «Отмена», а очистка — залитый кружок с крестиком.
 * Только для телефона: на десктопе остаётся прежняя шапка ChatsPanel.
 */

const DUR_OPEN = 182;
const DUR_CLOSE = 162;

function orbit(ctx: CanvasRenderingContext2D, logo: HTMLImageElement, cx: number, cy: number, p: number, color = '#4da2fc') {
  const bound = (x: number) => Math.max(0, Math.min(1, x));
  const s = (x: number) => { x = bound(x); return x * x * (3 - 2 * x); };
  ctx.save();
  ctx.translate(cx, cy);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const m = s(p / 0.37);
  if (m < 1) { ctx.globalAlpha = 1 - m; ctx.drawImage(logo, -15, -15, 30, 30); }
  if (p > 0) {
    ctx.globalAlpha = m;
    ctx.translate(-1.6 * p, -1.7 * p);
    const big = 13.45 - 6.25 * p;
    const small = 5.8 + 1.4 * p;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    for (let i = 0; i < 3; i++) {
      ctx.save();
      ctx.rotate((i * 60 + 30 + 64 * p) * Math.PI / 180);
      ctx.lineWidth = 1.96 - 0.19 * p;
      ctx.globalAlpha = m * (i === 0 ? 1 : 1 - s((p - 0.52) / 0.45));
      ctx.beginPath();
      ctx.ellipse(0, 0, big, small, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    const a = s((p - 0.1) / 0.83);
    const handle = s((p - 0.45) / 0.55);
    ctx.globalAlpha = m;
    ctx.beginPath();
    ctx.arc(a * 5.25, a * 5.25, 4.7 - 3.68 * a, 0, Math.PI * 2);
    ctx.fill();
    if (handle > 0) {
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(5, 5);
      ctx.lineTo(5 + 5 * handle, 5 + 5 * handle);
      ctx.stroke();
    }
  }
  ctx.restore();
}

export default function MobileChatsHead({ query, onQuery, archiveView, onArchiveBack, toolsAnchor, onToolsAnchor, status, scrolled, inputRef, headRef }: {
  query: string;
  onQuery: (value: string) => void;
  archiveView: boolean;
  onArchiveBack: () => void;
  toolsAnchor: MenuAnchor | null;
  onToolsAnchor: (anchor: MenuAnchor | null) => void;
  status: string;
  scrolled: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  headRef: RefObject<HTMLElement | null>;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const logoRef = useRef<HTMLImageElement | null>(null);
  const phaseRef = useRef(0);
  const rafRef = useRef(0);
  const queryRef = useRef(query);
  const activeRef = useRef(false);
  const blurTimer = useRef(0);
  const [active, setActive] = useState(false);
  queryRef.current = query;

  const paint = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    ctx.setTransform(4, 0, 0, 4, 0, 0);
    ctx.clearRect(0, 0, 32, 32);
    const logo = logoRef.current;
    if (logo?.naturalWidth) orbit(ctx, logo, 16, 16, phaseRef.current);
    formRef.current?.style.setProperty('--u', String(phaseRef.current));
  }, []);

  useEffect(() => {
    const logo = new Image();
    logo.onload = () => { logoRef.current = logo; paint(); };
    logo.src = '/icons/shar-logo.svg';
    return () => { cancelAnimationFrame(rafRef.current); window.clearTimeout(blurTimer.current); };
  }, [paint]);

  const activate = useCallback((on: boolean) => {
    if (on === activeRef.current) return;
    activeRef.current = on;
    setActive(on);
    cancelAnimationFrame(rafRef.current);
    const from = phaseRef.current;
    const to = on ? 1 : 0;
    const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : on ? DUR_OPEN : DUR_CLOSE;
    if (!duration) { phaseRef.current = to; paint(); return; }
    const start = performance.now();
    const run = (t: number) => {
      const p = Math.min(1, Math.max(0, (t - start) / duration));
      const eased = p * p * (3 - 2 * p);
      phaseRef.current = from + (to - from) * eased;
      paint();
      if (p < 1) rafRef.current = requestAnimationFrame(run);
    };
    run(start);
  }, [paint]);

  const cancel = useCallback(() => {
    window.clearTimeout(blurTimer.current);
    onQuery('');
    inputRef.current?.blur();
    activate(false);
  }, [activate, inputRef, onQuery]);

  const placeholder = archiveView ? 'Поиск в архиве' : 'Поиск по чатам';

  return (
    <header ref={headRef} className="cxl-mhead" data-scrolled={scrolled ? 'true' : undefined}>
      <form
        ref={formRef}
        role="search"
        autoComplete="off"
        data-active={active ? 'true' : undefined}
        onSubmit={(e) => { e.preventDefault(); inputRef.current?.blur(); }}
      >
        <label htmlFor="cxl-mq">
          <canvas ref={canvasRef} width={128} height={128} aria-hidden="true" />
          <input
            ref={inputRef}
            id="cxl-mq"
            type="search"
            inputMode="search"
            enterKeyHint="search"
            value={query}
            placeholder={placeholder}
            aria-label={placeholder}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => onQuery(e.target.value)}
            onFocus={() => { window.clearTimeout(blurTimer.current); activate(true); }}
            onBlur={(e) => {
              const related = e.relatedTarget as Node | null;
              if (related && formRef.current?.contains(related)) return;
              window.clearTimeout(blurTimer.current);
              blurTimer.current = window.setTimeout(() => {
                if (!formRef.current?.contains(document.activeElement) && !queryRef.current) cancel();
              }, 80);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { e.preventDefault(); cancel(); }
            }}
          />
          <button
            type="button"
            className="cxl-mclear"
            aria-label="Очистить поиск"
            onPointerDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.preventDefault();
              onQuery('');
              inputRef.current?.focus();
            }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="10" fill="currentColor" stroke="none" />
              <path d="M8.2 8.2 15.8 15.8M15.8 8.2 8.2 15.8" stroke="var(--surface-panel)" strokeWidth="2.1" strokeLinecap="round" fill="none" />
            </svg>
          </button>
        </label>
        <button
          type="button"
          className="cxl-maction"
          aria-label={active ? 'Отмена' : 'Меню списка'}
          aria-haspopup={active ? undefined : 'menu'}
          aria-expanded={active ? undefined : Boolean(toolsAnchor)}
          onPointerDown={(e) => { if (active) e.preventDefault(); }}
          onClick={(e) => {
            if (active) { cancel(); return; }
            onToolsAnchor(toolsAnchor ? null : { element: e.currentTarget, align: 'end' });
          }}
        >
          <span className="cxl-mmore" aria-hidden="true">
            <svg viewBox="0 0 24 24"><circle cx="5.5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="18.5" cy="12" r="2" /></svg>
          </span>
          <span className="cxl-mcancel" aria-hidden="true">Отмена</span>
        </button>
      </form>
      {archiveView && (
        <button type="button" className="cxl-mback" onClick={onArchiveBack}>
          <ArrowLeft size={16} aria-hidden="true" /> Назад к активным чатам
        </button>
      )}
      {status !== 'open' && (
        <div className="cxl-mstatus" role="status" data-tone={status === 'connecting' ? undefined : 'warn'}>
          {status === 'connecting' ? 'Подключаюсь…' : 'Нет связи'}
        </div>
      )}
    </header>
  );
}
