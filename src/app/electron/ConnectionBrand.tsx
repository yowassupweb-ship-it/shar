import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { useSpotlight } from '@/features/spotlight';
import type { RealtimeStatus } from '@/shared/realtime/realtime';
import SharMark from '@/shared/ui/SharMark';
import spinningMark from '../../../desktop/electron/splash-logo.svg?url';

const labels = {
  open: 'ШАР',
  connecting: 'Подключение…',
  down: 'Нет связи',
  restored: 'На связи',
};

/** Короткие попытки переподключения не должны мигать между «Нет связи» и «Подключение». */
export default function ConnectionBrand({ status }: { status: RealtimeStatus }) {
  const { pathname } = useLocation();
  const searching = useSpotlight((s) => s.open);
  const [phase, setPhase] = useState<keyof typeof labels>(status === 'down' ? 'down' : 'open');
  const lost = useRef(status === 'down');
  useEffect(() => {
    if (status === 'down') {
      lost.current = true;
      setPhase('down');
      return;
    }
    if (status === 'connecting') {
      const timer = window.setTimeout(() => setPhase('connecting'), 180);
      return () => window.clearTimeout(timer);
    }
    if (!lost.current) {
      setPhase('open');
      return;
    }
    lost.current = false;
    setPhase('restored');
    const timer = window.setTimeout(() => setPhase('open'), 920);
    return () => window.clearTimeout(timer);
  }, [status]);

  return (
    <div className="ntb-brand" data-state={phase} data-searching={searching && phase === 'open' || undefined} role="status" aria-atomic="true">
      <span className="ntb-mark" aria-hidden="true">
        {phase === 'connecting' ? (
          <picture>
            <source media="(prefers-reduced-motion: reduce)" srcSet="/icons/shar-logo.svg" />
            <img src={spinningMark} alt="" width="22" height="22" draggable={false} />
          </picture>
        ) : <SharMark key={pathname} size={22} />}
        {phase === 'open' && (
          <svg className="ntb-lens" viewBox="0 0 22 22">
            <ellipse cx="11" cy="11" rx="9" ry="3.8" />
            <ellipse cx="11" cy="11" rx="9" ry="3.8" />
            <ellipse cx="11" cy="11" rx="9" ry="3.8" />
            <path pathLength="1" d="M14 14 19 19" />
          </svg>
        )}
        {phase === 'down' && (
          <svg viewBox="0 0 20 20">
            <path className="ntb-wave" d="M1.5 7.2 Q3 5.85 4.65 5.1 M8.7 4 Q14 3.45 18.5 7.2" />
            <path className="ntb-wave" d="M4.3 10.1 Q5.85 8.7 7.75 8.2 M12.5 8.3 Q14.3 8.8 15.7 10.1" />
            <path d="M7.1 13 Q9 11.25 11.15 12" />
            <circle cx="10" cy="15.9" r="1.15" fill="currentColor" stroke="none" />
            <path className="ntb-trace" pathLength="1" d="M3 2.8 17 16.8" />
          </svg>
        )}
        {phase === 'restored' && (
          <svg viewBox="0 0 20 20">
            <circle cx="10" cy="10" r="8" />
            <path className="ntb-trace" pathLength="1" d="m6.3 10 2.5 2.5 5-5" />
          </svg>
        )}
      </span>
      <span key={phase} className={phase === 'open' ? 'ntb-name' : 'ntb-conn'}>{labels[phase]}</span>
    </div>
  );
}
