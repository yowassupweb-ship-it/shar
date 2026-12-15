import { listenIntent } from '@/shared/navigation/quickIntent';
import { useCompactLayout } from '@/shared/layout/policy';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AlertCircle, Cake, ChevronLeft, ChevronRight, Copy, LogOut, Pencil, Plus, RotateCw, Trash2 } from 'lucide-react';
import { showToast } from '@/shared/ui/Toast';
import { useShellOptions } from '@/shared/shell/ShellContext';
import { askConfirm, Menu, MenuItem, type MenuAnchor } from '@/shared/ui/overlay';
import { byStart } from './model';
import { deleteEvent, isMine, leaveEvent, loadRange, myId, reload, updateEvent, useCalendar, type Scope } from './api';
import EventEditor, { askScope, newDraft, type EditorState } from './EventEditor';
import { DayAgenda, MiniMonth, MonthView } from './MonthViews';
import TimeGrid from './TimeGrid';
import { birthdayEvents, isBirthdayEvent, loadBirthdays, useBirthdays } from '@/features/birthdays';
import { isTaskEvent, loadTasks, taskEvents, taskIdOfEvent, useTasks } from '@/features/tasks';
import { navigate } from '@/shared/navigation/navigate';
import { links } from '@/shared/navigation/routes';
import {
  addDays, addMinutes, COLORS, colorVar, dayIso, localIso, monthGrid, MONTHS, MONTHS_GEN, parseLocal, sameDay, startOfDay,
  startOfMonth, startOfWeek, weekdayIndex, WEEKDAYS_FULL, type CalEvent,
} from './model';

/**
 * Раздел «Календарь» нового Шара. Один календарь — личный; событием можно
 * поделиться с людьми или со всеми (см. EventEditor).
 *
 * Клавиши (как в «Календаре» macOS): T — сегодня, ←/→ — назад/вперёд,
 * D/W/M — день/неделя/месяц, N — новое событие. Считаются по физической
 * клавише, поэтому работают и в русской раскладке.
 */

type View = 'day' | 'week' | 'month';

const subscribeNoop = () => () => {};


function rangeOf(view: View, anchor: Date): { from: Date; to: Date } {
  if (view === 'day') return { from: startOfDay(anchor), to: addDays(startOfDay(anchor), 1) };
  if (view === 'week') { const s = startOfWeek(anchor); return { from: s, to: addDays(s, 7) }; }
  const grid = monthGrid(anchor);
  return { from: grid[0], to: addDays(grid[grid.length - 1], 1) };
}

/** Ссылка из поиска: ?event=<id>&date=YYYY-MM-DD — показать этот день и открыть событие. */
function readEventLink(): { id: string; day: Date | null } | null {
  if (typeof window === 'undefined') return null;
  const p = new URLSearchParams(window.location.search);
  const id = p.get('event');
  if (!id) return null;
  const date = p.get('date');
  return { id, day: date && /^\d{4}-\d{2}-\d{2}/.test(date) ? startOfDay(parseLocal(date)) : null };
}

function titleOf(view: View, anchor: Date): { main: string; sub?: string } {
  if (view === 'month') return { main: MONTHS[anchor.getMonth()], sub: String(anchor.getFullYear()) };
  if (view === 'day') {
    return { main: `${anchor.getDate()} ${MONTHS_GEN[anchor.getMonth()]}`, sub: `${WEEKDAYS_FULL[weekdayIndex(anchor)]}, ${anchor.getFullYear()}` };
  }
  const s = startOfWeek(anchor);
  const e = addDays(s, 6);
  const main = s.getMonth() === e.getMonth() ? MONTHS[s.getMonth()] : `${MONTHS[s.getMonth()].slice(0, 3)} – ${MONTHS[e.getMonth()].slice(0, 3)}`;
  return { main, sub: String(e.getFullYear()) };
}

export default function CalendarScreen() {
  const mounted = useSyncExternalStore(subscribeNoop, () => true, () => false);
  const narrow = useCompactLayout();
  const [viewPref, setViewPref] = useState<View>('month');
  // В compact-режиме недели нет: семь колонок по 50px не читаются.
  const view: View = narrow && viewPref === 'week' ? 'month' : viewPref;
  const eventLink = useRef(readEventLink());
  const startDay = () => eventLink.current?.day ?? startOfDay(new Date());
  const [anchor, setAnchor] = useState(startDay);
  const [selected, setSelected] = useState(startDay);
  const [miniMonth, setMiniMonth] = useState(() => startOfMonth(startDay()));
  const [editor, setEditor] = useState<EditorState | null>(null);
  const mainRef = useRef<HTMLElement>(null);
  const [evMenu, setEvMenu] = useState<{ event: CalEvent; anchor: MenuAnchor } | null>(null);
  const showMenu = useCallback((event: CalEvent, at: { x: number; y: number }) => { if (!isBirthdayEvent(event.id) && !isTaskEvent(event.id)) setEvMenu({ event, anchor: at }); }, []);
  const stored = useCalendar((s) => s.events);
  const birthdays = useBirthdays((s) => s.items);
  useEffect(() => { void loadBirthdays(); }, []);
  // Задачи со сроком — на календаре: срок живёт в задаче, здесь он только показан.
  const tasks = useTasks((s) => s.tasks);
  useEffect(() => { void loadTasks(); }, []);
  const phase = useCalendar((s) => s.phase);

  // Календарь всегда открывается месяцем; день и неделя — на время просмотра.
  const setView = useCallback((v: View) => setViewPref(v), []);

  const range = useMemo(() => rangeOf(view, anchor), [view, anchor]);
  const fromIso = localIso(range.from);
  const toIso = localIso(range.to);
  // Дни рождения коллег — ежегодные события на весь день поверх своих.
  const events = useMemo(() => {
    const extra = [...(birthdays.length ? birthdayEvents(birthdays, range.from, range.to) : []), ...taskEvents(tasks, range.from, range.to)];
    return extra.length ? [...stored, ...extra].sort(byStart) : stored;
  }, [stored, birthdays, tasks, range]);
  useEffect(() => { void loadRange(fromIso, toIso); }, [fromIso, toIso]);

  const goToday = useCallback(() => {
    const t = startOfDay(new Date());
    setAnchor(t); setSelected(t); setMiniMonth(startOfMonth(t));
  }, []);
  useShellOptions({ onReselect: goToday });

  const step = useCallback((dir: number) => {
    setAnchor((a) => {
      const next = view === 'day' ? addDays(a, dir) : view === 'week' ? addDays(a, dir * 7) : new Date(a.getFullYear(), a.getMonth() + dir, 1);
      setMiniMonth(startOfMonth(next));
      if (view !== 'month') setSelected(next);
      return next;
    });
  }, [view]);

  const pickDay = useCallback((d: Date) => {
    const day = startOfDay(d);
    setSelected(day);
    setAnchor(day);
    setMiniMonth(startOfMonth(day));
  }, []);

  // Листание мини-календаря двигает и большой: «Месяц» — на тот же месяц, «Неделя» и «День» —
  // на то же число в новом месяце (31-е в коротком месяце — его последний день).
  const miniStep = useCallback((m: Date) => {
    setMiniMonth(m);
    if (view === 'month') { setAnchor(startOfMonth(m)); return; }
    setAnchor((a) => {
      const last = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
      const next = new Date(m.getFullYear(), m.getMonth(), Math.min(a.getDate(), last));
      setSelected(next);
      return next;
    });
  }, [view]);

  const openDay = useCallback((d: Date) => { pickDay(d); setView('day'); }, [pickDay, setView]);

  const createAt = useCallback((start: Date, end?: Date, allDay = false) => {
    setEditor({ mode: 'new', draft: newDraft(start, end, allDay) });
  }, []);

  /** Новое событие «от кнопки»: ближайший получас выбранного дня. */
  const createDefault = useCallback(() => {
    const now = new Date();
    const base = sameDay(selected, now) ? now : new Date(selected.getFullYear(), selected.getMonth(), selected.getDate(), 9);
    const start = new Date(base);
    start.setMinutes(Math.ceil(base.getMinutes() / 30) * 30, 0, 0);
    createAt(start, addMinutes(start, 60));
  }, [selected, createAt]);

  // Быстрое действие из нижней полосы («Новое событие» по правому клику).
  const createDefaultRef = useRef(createDefault);
  createDefaultRef.current = createDefault;
  useEffect(() => listenIntent(['new-event'], () => createDefaultRef.current()), []);

  const openEvent = useCallback((e: CalEvent) => {
    // День рождения — не событие для правки, а поздравление: показываем плашку с тортом вместо «i».
    if (isBirthdayEvent(e.id)) {
      showToast(`${e.title.replace(/^🎂\s*/, '')}. ${e.description}`, 'info', <Cake size={20} />);
      return;
    }
    if (isTaskEvent(e.id)) { navigate(links.task(taskIdOfEvent(e.id))); return; }
    setEditor({ mode: 'edit', event: e });
  }, []);

  // Событие из ссылки (поиск): ждём, пока загрузится нужный период, и открываем его один раз.
  useEffect(() => {
    const link = eventLink.current;
    if (!link) return;
    const found = events.find((e) => e.id === link.id || e.masterId === link.id);
    if (found) { eventLink.current = null; setEditor({ mode: 'edit', event: found }); return; }
    if (phase === 'ready') { eventLink.current = null; showToast('Событие не найдено или к нему нет доступа', 'error'); }
  }, [events, phase]);

  const move = useCallback(async (e: CalEvent, start: Date, end: Date) => {
    let scope: Scope = 'all';
    if (e.masterId) {
      const picked = await askScope('edit');
      if (!picked) return;
      scope = picked;
    }
    try {
      await updateEvent(e, { start: localIso(start), end: localIso(end) }, scope);
    } catch {
      showToast('Не перенеслось — нет связи с сервером.', 'error');
    }
  }, []);

  /** Удалить: у серии — спросить, что именно; обычное — подтвердить. */
  const removeEvent = useCallback(async (e: CalEvent) => {
    if (!isMine(e)) return;
    let scope: Scope = 'all';
    if (e.masterId) {
      const picked = await askScope('delete');
      if (!picked) return;
      scope = picked;
    } else if (!await askConfirm({ title: `Удалить «${e.title || 'Без названия'}»?`, confirm: 'Удалить', tone: 'danger' })) {
      return;
    }
    try { await deleteEvent(e, scope); } catch { showToast('Не удалилось — нет связи с сервером.', 'error'); }
  }, []);

  /** Копия — редактор с теми же полями: дату и время можно поправить до сохранения. */
  const duplicate = useCallback((e: CalEvent) => {
    const mine = isMine(e);
    setEditor({ mode: 'new', draft: {
      title: e.title, description: e.description, start: e.start, end: e.end, allDay: e.allDay, location: e.location,
      color: e.color, reminderMinutesBefore: e.reminderMinutesBefore ?? null, recurrenceRule: null,
      participants: mine ? e.participants : [], sharedWithAll: mine ? e.sharedWithAll : false,
      sharedDepartments: mine ? e.sharedDepartments : [], participantsCanEdit: mine ? e.participantsCanEdit : false,
    } });
  }, []);

  const recolor = useCallback((e: CalEvent, color: string) => {
    updateEvent(e, { color }, 'all').catch(() => showToast('Не сохранилось — нет связи с сервером.', 'error'));
  }, []);

  const moveToDay = useCallback((e: CalEvent, day: Date) => {
    const s = parseLocal(e.start);
    const shift = Math.round((startOfDay(day).getTime() - startOfDay(s).getTime()) / 86400000);
    if (!shift) return;
    void move(e, addDays(s, shift), addDays(parseLocal(e.end), shift));
  }, [move]);

  // ── Клавиши ─────────────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (editor || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (document.querySelector('.nx-scrim, .nx-menu, dialog.sm-dialog[open]')) return;
      const code = e.code;
      if (code === 'ArrowLeft') { e.preventDefault(); step(-1); } else if (code === 'ArrowRight') { e.preventDefault(); step(1); } else if (code === 'KeyT') goToday();
      else if (code === 'KeyD') setView('day');
      else if (code === 'KeyW' && !narrow) setView('week');
      else if (code === 'KeyM') setView('month');
      else if (code === 'KeyN') { e.preventDefault(); createDefault(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor, step, goToday, setView, createDefault, narrow]);

  // Свайп вбок на телефоне — предыдущий/следующий день или месяц (неделя на компакте скрыта).
  // Горизонтальный жест ловим только при явном перевесе по X; вертикальная прокрутка остаётся браузеру.
  useEffect(() => {
    const el = mainRef.current;
    if (!el || !narrow) return undefined;
    let start: { x: number; y: number; t: number; id: number; horizontal: boolean | null } | null = null;
    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) { start = null; return; }
      if (document.querySelector('.nx-scrim, .nx-menu, dialog.sm-dialog[open]')) { start = null; return; }
      const t = e.touches[0];
      start = { x: t.clientX, y: t.clientY, t: performance.now(), id: t.identifier, horizontal: null };
    };
    const onMove = (e: TouchEvent) => {
      if (!start) return;
      const t = Array.from(e.touches).find((item) => item.identifier === start!.id);
      if (!t) return;
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      if (start.horizontal === null) {
        if (Math.abs(dx) + Math.abs(dy) < 10) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest('.ncal-mini') || Math.abs(dx) <= Math.abs(dy) * 1.25) { start.horizontal = false; return; }
        start.horizontal = true;
      }
      if (start.horizontal && e.cancelable) e.preventDefault();
    };
    const onEnd = (e: TouchEvent) => {
      if (!start) return;
      const t = Array.from(e.changedTouches).find((item) => item.identifier === start!.id);
      const st = start;
      start = null;
      if (!t || !st.horizontal) return;
      const dx = t.clientX - st.x;
      const dt = Math.max(1, performance.now() - st.t);
      if (Math.abs(dx) > 48 || (Math.abs(dx) > 24 && Math.abs(dx) / dt > 0.35)) step(dx < 0 ? 1 : -1);
    };
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd, { passive: true });
    el.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onEnd);
    };
  }, [narrow, step]);

  if (!mounted) return null;

  const title = titleOf(view, anchor);
  const days = view === 'day' ? [anchor] : view === 'week' ? Array.from({ length: 7 }, (_, i) => addDays(startOfWeek(anchor), i)) : [];
  const empty = phase === 'error' && events.length === 0;

  return (
    <div className="ncal" data-narrow={narrow ? 'true' : undefined}>
      {!narrow && (
        <aside className="ncal-side" aria-label="Обзор">
          <div className="ncal-side-head">
            <h1>Календарь</h1>
            <button type="button" className="nx-primary ncal-new" onClick={createDefault} title="Новое событие (N)">
              <Plus size={15} aria-hidden="true" /> Событие
            </button>
          </div>
          <MiniMonth month={miniMonth} selected={selected} events={events} onMonth={miniStep} onPick={pickDay} />
          <div className="ncal-side-agenda nx-scroll-y">
            <DayAgenda day={selected} events={events} onOpen={openEvent} onCreate={createDefault} onMenu={showMenu} />
          </div>
        </aside>
      )}

      <main className="ncal-main" ref={mainRef}>
        <header className="ncal-bar">
          <h2 className="ncal-bar-title">
            <b>{title.main}</b>{title.sub && <span>{title.sub}</span>}
          </h2>
          <div className="ncal-nav">
            <button type="button" className="nx-icon-btn" onClick={() => step(-1)} aria-label="Назад" title="Назад (←)"><ChevronLeft size={17} /></button>
            <button type="button" className="nx-ghost ncal-today" onClick={goToday} title="Сегодня (T)">Сегодня</button>
            <button type="button" className="nx-icon-btn" onClick={() => step(1)} aria-label="Вперёд" title="Вперёд (→)"><ChevronRight size={17} /></button>
          </div>
          <div className="nx-segment ncal-views" role="group" aria-label="Вид">
            <button type="button" aria-pressed={view === 'day'} onClick={() => setView('day')} title="День (D)">День</button>
            {!narrow && <button type="button" aria-pressed={view === 'week'} onClick={() => setView('week')} title="Неделя (W)">Неделя</button>}
            <button type="button" aria-pressed={view === 'month'} onClick={() => setView('month')} title="Месяц (M)">Месяц</button>
          </div>
          {narrow && (
            <button type="button" className="nx-primary-round" onClick={createDefault} aria-label="Новое событие"><Plus size={18} /></button>
          )}
        </header>

        {empty ? (
          <div className="nx-state" data-tone="danger" role="alert">
            <AlertCircle size={28} aria-hidden="true" />
            <h2>Не загрузил календарь</h2>
            <p>Сервер не ответил. Проверьте связь и повторите.</p>
            <button type="button" className="nx-ghost" onClick={() => void reload()}><RotateCw size={14} aria-hidden="true" /> Повторить</button>
          </div>
        ) : view === 'month' ? (
          <div className="ncal-month-wrap" data-loading={phase === 'loading' ? 'true' : undefined}>
            <MonthView
              anchor={anchor}
              events={events}
              selected={selected}
              compact={narrow}
              onSelect={(d) => { setSelected(startOfDay(d)); setMiniMonth(startOfMonth(d)); }}
              onOpenDay={narrow ? (d) => setSelected(startOfDay(d)) : openDay}
              onCreate={(d) => createAt(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 9), undefined)}
              onOpen={openEvent}
              onMoveToDay={moveToDay}
              onMenu={showMenu}
              onDelete={(e) => void removeEvent(e)}
            />
            {narrow && (
              <div className="ncal-month-agenda nx-scroll-y">
                <DayAgenda day={selected} events={events} onOpen={openEvent} onCreate={createDefault} />
              </div>
            )}
          </div>
        ) : (
          <TimeGrid days={days} events={events} onCreate={createAt} onOpen={openEvent} onMove={(e, s, en) => void move(e, s, en)} onPickDay={openDay}
            onMenu={showMenu} onDelete={(e) => void removeEvent(e)} />
        )}
      </main>

      {editor && <EventEditor key={editor.mode === 'edit' ? editor.event.id : dayIso(parseLocal(editor.draft.start))} state={editor} onClose={() => setEditor(null)} />}
      {evMenu && (() => {
        const e = evMenu.event;
        const mine = isMine(e);
        const close = () => setEvMenu(null);
        return (
          <Menu anchor={evMenu.anchor} label={e.title || 'Событие'} onClose={close}>
            <MenuItem icon={<Pencil size={16} />} onSelect={() => { close(); openEvent(e); }}>{mine ? 'Открыть' : 'Подробнее'}</MenuItem>
            <MenuItem icon={<Copy size={16} />} onSelect={() => { close(); duplicate(e); }}>Дублировать…</MenuItem>
            {mine && (
              <>
                <div className="nx-menu-sep" />
                <div className="ncal-menu-colors" role="group" aria-label="Цвет">
                  {COLORS.map((c) => (
                    <button key={c.id} type="button" className="ncal-swatch" aria-label={c.label} title={c.label}
                      aria-checked={(e.color || 'blue') === c.id} role="radio"
                      style={{ '--ev': colorVar(c.id) } as React.CSSProperties}
                      onClick={() => { close(); recolor(e, c.id); }} />
                  ))}
                </div>
                <div className="nx-menu-sep" />
                <MenuItem icon={<Trash2 size={16} />} tone="danger" onSelect={() => { close(); void removeEvent(e); }}>Удалить</MenuItem>
              </>
            )}
            {!mine && !e.sharedWithAll && e.participants.includes(myId()) && (
              <MenuItem icon={<LogOut size={16} />} tone="danger" onSelect={() => {
                close();
                leaveEvent(e).catch(() => showToast('Не получилось — нет связи с сервером.', 'error'));
              }}>Убрать из моего календаря</MenuItem>
            )}
          </Menu>
        );
      })()}
    </div>
  );
}
