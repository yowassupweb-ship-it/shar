import { useCallback, useEffect, useRef, useState } from 'react';
import ConnectionBrand from './ConnectionBrand';
import { useNavigate } from 'react-router';
import { BellRing, Check, Copy, Minus, MoreVertical, PhoneCall, RefreshCw, RotateCw, Square, X } from 'lucide-react';
import { CpuGlyph, RamGlyph, VramGlyph } from '@/shared/ui/HardwareGlyphs';
import { SearchIcon } from '@/shared/ui/SearchIcon';
import { isNotifications, useChatStore } from '@/features/chat';
import { openSpotlight } from '@/features/spotlight';
import { links } from '@/shared/navigation/routes';
import { showToast } from '@/shared/ui/Toast';
import { readChatPrefs } from '@/shared/settings/chatPrefs';
import type { UpdaterStatus } from '@/shared/types/electron';
import { Spinner } from '@/shared/ui/Spinner';
import './electron.css';
import './electronMotion.css';

/**
 * Шапка окна для компьютера (Electron): окно без системной рамки, поэтому
 * перетаскивание, свернуть / развернуть / закрыть и масштаб — здесь.
 * Слева — знак и состояние связи, по центру — звонок или счётчик уведомлений,
 * справа — обновление, меню и кнопки окна. В браузере не рисуется.
 */

export const TITLEBAR_HEIGHT = 30;
const clampZoom = (n: number) => Math.max(50, Math.min(300, Math.round(n)));

/**
 * Масштаб окна по Ctrl+колесу — настройка, по умолчанию выключено: окно случайно «уплывало» при прокрутке с зажатым
 * Ctrl. Выключено — гасим событие, пока его не забрал кто-то раньше (у листа документа своё Ctrl+колесо — масштаб
 * листа, он обрабатывает событие сам и продолжает работать).
 */
const WHEEL_ZOOM_KEY = 'nx:ctrl-wheel-zoom';
const readWheelZoom = () => { try { return localStorage.getItem(WHEEL_ZOOM_KEY) === '1'; } catch { return false; } };

interface CallIsland { state: string | null; callerName?: string }

export default function ElectronTitlebar() {
  const desk = typeof window !== 'undefined' ? window.sharDesktop : undefined;
  const navigate = useNavigate();
  const status = useChatStore((s) => s.status);
  const notifications = useChatStore((s) => Object.values(s.chats).find((c) => isNotifications(c)));
  const unread = Number(notifications?.unreadCount || 0);

  const [maximized, setMaximized] = useState(false);
  const [menu, setMenu] = useState(false);
  const [zoom, setZoom] = useState(100);
  const [wheelZoom, setWheelZoom] = useState(readWheelZoom);
  useEffect(() => {
    if (!desk || wheelZoom) return undefined;
    const block = (e: WheelEvent) => { if (e.ctrlKey) e.preventDefault(); };
    window.addEventListener('wheel', block, { passive: false });
    return () => window.removeEventListener('wheel', block);
  }, [desk, wheelZoom]);
  const toggleWheelZoom = () => setWheelZoom((v) => { try { localStorage.setItem(WHEEL_ZOOM_KEY, v ? '0' : '1'); } catch { /* без памяти */ } return !v; });
  const [call, setCall] = useState<CallIsland | null>(null);
  const [update, setUpdate] = useState<UpdaterStatus | null>(null);
  const [showSystemLoad, setShowSystemLoad] = useState(() => readChatPrefs().showSystemLoad === true);
  const [sysLoad, setSysLoad] = useState<{ cpu: number | null; ram: number | null; vram: number | null } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const zoomRequest = useRef(0);

  // Настройка «Показать состояние системы» из «Внешнего вида» — сразу реагируем.
  useEffect(() => {
    const sync = () => setShowSystemLoad(readChatPrefs().showSystemLoad === true);
    window.addEventListener('chatSettingsChanged', sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('chatSettingsChanged', sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  useEffect(() => {
    if (!desk?.system?.getLoad || !showSystemLoad) {
      setSysLoad(null);
      return undefined;
    }
    let alive = true;
    const tick = async () => {
      try {
        const value = await desk.system!.getLoad();
        if (alive) setSysLoad({ cpu: value.cpu, ram: value.ram, vram: value.vram });
      } catch { /* IPC недоступен — просто не показываем */ }
    };
    void tick();
    const timer = window.setInterval(() => { void tick(); }, 2000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [desk, showSystemLoad]);

  // Высота шапки — переменной: корень .nx и шторки встают под неё.
  useEffect(() => {
    if (!desk) return undefined;
    const root = document.documentElement;
    root.style.setProperty('--electron-titlebar-height', `${TITLEBAR_HEIGHT}px`);
    root.style.setProperty('--shar-electron-header-h', `${TITLEBAR_HEIGHT}px`);
    return () => { root.style.removeProperty('--electron-titlebar-height'); root.style.removeProperty('--shar-electron-header-h'); };
  }, [desk]);

  useEffect(() => {
    if (!desk) return undefined;
    void desk.windowControls.isMaximized().then((v) => setMaximized(Boolean(v))).catch(() => undefined);
    const offs = [
      desk.windowControls.onMaximizedChanged((v) => setMaximized(Boolean(v))),
      desk.call?.onIslandUpdate?.((d) => setCall(d && d.state ? d : null)),
      desk.updater?.onStatus((d) => {
        // Загрузка идёт тихо, без индикатора: о новой версии сообщает готовая кнопка.
        if (d.state === 'updated') { showToast(`Шар обновлён${d.version ? ` до версии ${d.version}` : ''}`, 'success'); setUpdate(null); return; }
        if (d.state === 'error') { showToast(d.message || 'Не удалось обновиться', 'error'); setUpdate((prev) => (prev?.state === 'installing' ? { state: 'downloaded', version: prev.version } : prev)); return; }
        setUpdate((prev) => (d.state === 'downloading' && prev?.state === 'downloaded' ? prev : d));
      }),
    ];
    return () => offs.forEach((off) => { if (typeof off === 'function') off(); });
  }, [desk]);

  useEffect(() => {
    if (!menu) return undefined;
    const request = zoomRequest.current;
    void Promise.resolve(desk?.windowControls.getZoom()).then((z) => {
      if (typeof z === 'number' && request === zoomRequest.current) setZoom(clampZoom(z));
    }).catch(() => undefined);
    const outside = (e: MouseEvent) => { if (!menuRef.current?.contains(e.target as Node)) setMenu(false); };
    const dismiss = () => setMenu(false);
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setMenu(false);
        menuButton.current?.focus({ preventScroll: true });
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('.ntb-menu button:enabled') || []);
      if (!buttons.length) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const prev = e.key === 'ArrowUp' || e.key === 'ArrowLeft';
      const next = e.key === 'Home' ? 0 : e.key === 'End' || (i < 0 && prev) ? buttons.length - 1
        : (i + (prev ? -1 : 1) + buttons.length) % buttons.length;
      buttons[next].focus({ preventScroll: true });
    };
    document.addEventListener('mousedown', outside);
    window.addEventListener('keydown', key, true);
    window.addEventListener('blur', dismiss);
    return () => {
      document.removeEventListener('mousedown', outside);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', dismiss);
    };
  }, [menu, desk]);

  const applyZoom = useCallback(async (next: number) => {
    const request = ++zoomRequest.current;
    const value = clampZoom(next);
    setZoom(value);
    try {
      const applied = await desk?.windowControls.setZoom(value);
      if (request === zoomRequest.current && typeof applied === 'number') setZoom(clampZoom(applied));
    } catch {
      const actual = await desk?.windowControls.getZoom().catch(() => undefined);
      if (request !== zoomRequest.current) return;
      if (typeof actual === 'number') setZoom(clampZoom(actual));
      showToast('Не удалось изменить масштаб окна', 'error');
    }
  }, [desk]);

  // Ctrl+колесо при включённой настройке: Electron сам окно не масштабирует (только сообщает о жесте), поэтому
  // шагаем тем же масштабом, что и кнопки ± в меню. Листы документов и таблиц забирают Ctrl+колесо себе
  // (preventDefault) — там масштабируется лист, а не окно.
  const zoomNow = useRef(zoom);
  zoomNow.current = zoom;
  useEffect(() => {
    if (!desk || !wheelZoom) return undefined;
    const request = zoomRequest.current;
    void Promise.resolve(desk.windowControls.getZoom()).then((z) => {
      if (typeof z === 'number' && request === zoomRequest.current) { zoomNow.current = clampZoom(z); setZoom(zoomNow.current); }
    }).catch(() => undefined);
    let acc = 0;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey || e.defaultPrevented) return;
      e.preventDefault();
      acc += e.deltaY;
      if (Math.abs(acc) < 50) return;
      const next = clampZoom(zoomNow.current + (acc < 0 ? 10 : -10));
      acc = 0;
      zoomNow.current = next;
      void applyZoom(next);
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, [desk, wheelZoom, applyZoom]);

  if (!desk) return null;

  return (
    <header id="shar-titlebar" className="electron-header-pill ntb">
      <ConnectionBrand status={status} />

      {showSystemLoad && (
        <div
          className="ntb-sysload"
          role="group"
          aria-label={[
            `CPU: ${sysLoad?.cpu != null ? `${sysLoad.cpu}%` : 'нет данных'}`,
            `RAM: ${sysLoad?.ram != null ? `${sysLoad.ram}%` : 'нет данных'}`,
            sysLoad?.vram != null ? `VRAM: ${sysLoad.vram}%` : '',
          ].filter(Boolean).join(', ')}
        >
          <span className="ntb-metric" title={`CPU: ${sysLoad?.cpu != null ? `${sysLoad.cpu}%` : '…'}`}>
            <CpuGlyph size={14} />
            <span>{sysLoad?.cpu != null ? `${sysLoad.cpu}%` : '—'}</span>
          </span>
          <span className="ntb-metric" title={`RAM: ${sysLoad?.ram != null ? `${sysLoad.ram}%` : '…'}`}>
            <RamGlyph size={14} />
            <span>{sysLoad?.ram != null ? `${sysLoad.ram}%` : '—'}</span>
          </span>
          {sysLoad?.vram != null && (
            <span className="ntb-metric" title={`VRAM: ${sysLoad.vram}%`}>
              <VramGlyph size={14} />
              <span>{sysLoad.vram}%</span>
            </span>
          )}
        </div>
      )}

      <button type="button" className="ntb-search" onClick={openSpotlight} title="Поиск по всему Шару — чаты, люди, документы, задачи, файлы, история (Ctrl+K)" aria-label="Поиск по Шару" aria-keyshortcuts="Control+k">
        <SearchIcon size={13} aria-hidden="true" />
        <span>Поиск по Шару</span>
        <kbd>Ctrl K</kbd>
      </button>

      {call ? (
        <div className="ntb-island ntb-call" role="group" aria-label="Звонок">
          <button type="button" className="ntb-call-main" title="Вернуться к звонку" onClick={() => desk.call?.islandAction('restore')}>
            <PhoneCall size={13} aria-hidden="true" />
            <span>{call.callerName || (call.state === 'ringing-in' ? 'Входящий звонок' : 'Звонок')}</span>
          </button>
          {call.state === 'ringing-in' && (
            <button type="button" className="ntb-round" data-tone="ok" title="Ответить" aria-label="Ответить" onClick={() => desk.call?.islandAction('answer')}><PhoneCall size={12} /></button>
          )}
          <button type="button" className="ntb-round" data-tone="danger" title={call.state === 'ringing-in' ? 'Отклонить' : 'Завершить'} aria-label="Завершить" onClick={() => desk.call?.islandAction('hangup')}><X size={12} /></button>
        </div>
      ) : unread > 0 && notifications ? (
        <button type="button" className="ntb-island ntb-notify" title="Уведомления" onClick={() => navigate(links.chat(String(notifications.id)))}>
          <BellRing size={12} aria-hidden="true" /> Уведомления <b>{unread > 99 ? '99+' : unread}</b>
        </button>
      ) : null}

      <div className="ntb-right">
        {(update?.state === 'downloaded' || update?.state === 'installing') && (
          <button type="button" className="ntb-update" data-state={update.state} disabled={update.state === 'installing'}
            title={update.state === 'downloaded' ? 'Установить обновление и перезапустить — это займёт меньше минуты' : 'Обновляю и перезапускаю…'}
            onClick={() => { setUpdate({ state: 'installing', version: update.version }); void desk.updater?.install(); }}>
            {update.state === 'downloaded'
              ? <><RefreshCw size={11} aria-hidden="true" /> Обновить{update.version ? ` v${update.version}` : ''}</>
              : <><Spinner size={11} /> Обновляю…</>}
          </button>
        )}

        <div className="ntb-menu-wrap" ref={menuRef} onBlur={(e) => {
          if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setMenu(false);
        }}>
          <button ref={menuButton} type="button" className="ntb-btn" aria-label="Меню" aria-haspopup="menu" aria-expanded={menu}
            onKeyDown={(e) => {
              if (menu || e.metaKey || e.ctrlKey || e.altKey || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
              e.preventDefault();
              const fromEnd = e.key === 'ArrowUp';
              setMenu(true);
              requestAnimationFrame(() => {
                const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('.ntb-menu button:enabled');
                if (items?.length) items[fromEnd ? items.length - 1 : 0].focus({ preventScroll: true });
              });
            }}
            onClick={() => setMenu((v) => !v)}><MoreVertical size={14} /></button>
          {menu && (
            <div className="ntb-menu" role="menu" aria-label="Меню окна">
              <div className="ntb-zoom" role="group" aria-label="Масштаб">
                <button type="button" title="Меньше" disabled={zoom <= 50} onClick={() => void applyZoom(zoom - 5)}>−</button>
                <button type="button" title="Сбросить масштаб" aria-live="polite" onClick={() => void applyZoom(100)}>{zoom}%</button>
                <button type="button" title="Больше" disabled={zoom >= 300} onClick={() => void applyZoom(zoom + 5)}>+</button>
              </div>
              <button type="button" role="menuitemcheckbox" aria-checked={wheelZoom} className="ntb-item ntb-check" onClick={toggleWheelZoom}>
                <span className="ntb-checkbox" aria-hidden="true">{wheelZoom && <Check size={11} strokeWidth={3} />}</span> Увеличение через Ctrl+скролл
              </button>
              <button type="button" role="menuitem" className="ntb-item" onClick={() => { setMenu(false); void desk.windowControls.reload(); }}><RotateCw size={14} aria-hidden="true" /> Обновить страницу</button>
            </div>
          )}
        </div>

        <div className="ntb-controls">
          <button type="button" className="ntb-btn" title="Свернуть" aria-label="Свернуть" onClick={() => void desk.windowControls.minimize()}><Minus size={14} /></button>
          <button type="button" className="ntb-btn" title={maximized ? 'Восстановить' : 'Развернуть'} aria-label={maximized ? 'Восстановить' : 'Развернуть'}
            onClick={() => void desk.windowControls.toggleMaximize().then((v) => setMaximized(Boolean(v)))}>
            {maximized ? <Copy size={12} /> : <Square size={12} />}
          </button>
          <button type="button" className="ntb-btn" data-close="true" title="Закрыть" aria-label="Закрыть" onClick={() => void desk.windowControls.close()}><X size={14} /></button>
        </div>
      </div>
    </header>
  );
}
