import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { AlertCircle, CalendarX, ChevronLeft, ChevronRight, Inbox, Plus, SlidersHorizontal } from 'lucide-react';
import { addDays, dayIso, MiniMonth, MONTHS, MONTHS_GEN, monthGrid, startOfMonth, startOfWeek, WEEKDAYS_FULL, weekdayIndex } from '@/features/calendar';
import { useChatStore } from '@/features/chat';
import { useCompactLayout } from '@/shared/layout/policy';
import { paths } from '@/shared/navigation/routes';
import { realtime } from '@/shared/realtime/realtime';
import { Avatar } from '@/shared/ui/Avatar';
import { Select } from '@/shared/ui/Select';
import { Spinner } from '@/shared/ui/Spinner';
import { showToast } from '@/shared/ui/Toast';
import { listLeadAssignments, loadLeadSettings, type LeadAssignment, type LeadManagement } from './api';
import { LeadAssignmentCancel } from './LeadAssignmentCancel';
import { LeadAssignmentEditor } from './LeadAssignmentEditor';
import { LeadDaySheet } from './LeadDaySheet';
import { assignmentColor, assignmentEvents, AssignmentCalendar, assignmentSiteLabel } from './AssignmentCalendar';
import './leads.css';

/**
 * Управление заявками — полноэкранный календарь назначений.
 *
 * Здесь видно, кто отвечает за заявки каждого сайта в какой день; старый недельный
 * график дежурств показывается теми же строками. Правила распределения и источники
 * переехали в «Настройки заявок»: календарь — основной экран, а не вкладка в форме.
 */

type View = 'week' | 'month';

const DATE_FORMAT = new Intl.DateTimeFormat('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });
const RANGE_FORMAT = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' });

const rangeOf = (view: View, anchor: Date) => {
  if (view === 'week') {
    const start = startOfWeek(anchor);
    return { from: start, to: addDays(start, 6) };
  }
  const grid = monthGrid(anchor);
  return { from: grid[0], to: grid[grid.length - 1] };
};

const titleOf = (view: View, anchor: Date) => {
  if (view === 'month') return { main: MONTHS[anchor.getMonth()], sub: String(anchor.getFullYear()) };
  const start = startOfWeek(anchor);
  const end = addDays(start, 6);
  const main = start.getMonth() === end.getMonth() ? MONTHS[start.getMonth()]
    : `${MONTHS[start.getMonth()].slice(0, 3)} – ${MONTHS[end.getMonth()].slice(0, 3)}`;
  return { main, sub: RANGE_FORMAT.formatRange(start, end) };
};

export default function LeadManagementScreen() {
  const narrow = useCompactLayout();
  const users = useChatStore((state) => state.users);
  const [management, setManagement] = useState<LeadManagement | null>(null);
  const [settingsError, setSettingsError] = useState('');
  const [settingsReload, setSettingsReload] = useState(0);
  const [view, setView] = useState<View>('month');
  const [anchor, setAnchor] = useState(() => startOfMonth(new Date()));
  const [selected, setSelected] = useState(() => new Date());
  const [site, setSite] = useState('');
  const [assignments, setAssignments] = useState<LeadAssignment[]>([]);
  const [listError, setListError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState<{ start: string; end?: string; site?: string } | null>(null);
  const [canceling, setCanceling] = useState<{ from: string; to: string; site?: string } | null>(null);
  const [daySheet, setDaySheet] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setSettingsError('');
    loadLeadSettings(controller.signal).then((settings) => {
      if (!settings.canManage || !('managers' in settings)) throw new Error('У вашей учётной записи нет доступа к управлению заявками.');
      setManagement(settings);
    }).catch((error: Error) => { if (!controller.signal.aborted) setSettingsError(error.message); });
    return () => controller.abort();
  }, [settingsReload]);

  useEffect(() => realtime.subscribe((event) => {
    if ((event as { type?: string }).type === 'leads_changed') setRevision((value) => value + 1);
  }), []);

  const range = useMemo(() => rangeOf(view, anchor), [view, anchor]);
  const from = dayIso(range.from);
  const to = dayIso(range.to);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setListError('');
    listLeadAssignments({ from, to, site: site || undefined }, controller.signal)
      .then((data) => setAssignments(data.assignments))
      .catch((error: Error) => { if (!controller.signal.aborted) setListError(error.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [from, to, site, revision]);

  const today = management?.currentDay || dayIso(new Date());
  const sites = useMemo(() => management?.sources || {}, [management]);
  const events = useMemo(() => assignmentEvents(assignments, sites), [assignments, sites]);
  const selectedKey = dayIso(selected);
  const selectedList = useMemo(
    () => assignments.filter((item) => item.start <= selectedKey && selectedKey <= item.end)
      .sort((a, b) => (a.startTime || '').localeCompare(b.startTime || '') || a.userName.localeCompare(b.userName, 'ru')),
    [assignments, selectedKey],
  );

  function step(direction: number) {
    if (view === 'week') {
      const next = addDays(startOfWeek(anchor), direction * 7);
      setAnchor(next);
      setSelected(next);
      return;
    }
    const next = new Date(anchor.getFullYear(), anchor.getMonth() + direction, 1);
    setAnchor(next);
    setSelected(next);
  }

  function goToday() {
    const now = new Date();
    setAnchor(startOfMonth(now));
    setSelected(now);
  }

  function pick(day: Date) {
    setSelected(day);
    if (view === 'month' && (day.getMonth() !== anchor.getMonth() || day.getFullYear() !== anchor.getFullYear())) setAnchor(startOfMonth(day));
    if (view === 'week') setAnchor(startOfWeek(day));
  }

  function openEditor(day: Date | string = selected, end?: string) {
    const start = typeof day === 'string' ? day : dayIso(day);
    setEditor({ start, end, site: site || undefined });
  }

  function pickMiniMonth(month: Date) {
    const last = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
    const next = new Date(month.getFullYear(), month.getMonth(), Math.min(selected.getDate(), last));
    setAnchor(view === 'month' ? startOfMonth(month) : next);
    setSelected(next);
  }

  const title = titleOf(view, anchor);
  const siteOptions = [{ value: '', label: 'Все сайты' },
    ...Object.entries(sites).map(([id, source]) => ({ value: id, label: source.url.replace(/^https:\/\//, '') || source.label }))];

  if (settingsError) {
    return (
      <div className="nx-page nx-scroll-y">
        <div className="nx-page-inner">
          <div className="nx-state" data-tone="danger" role="alert">
            <AlertCircle size={24} aria-hidden="true" />
            <p>{settingsError}</p>
            <button type="button" className="nx-ghost" onClick={() => setSettingsReload(settingsReload + 1)}>Повторить</button>
          </div>
        </div>
      </div>
    );
  }

  if (!management) {
    return <div className="nx-state nled-loading"><Spinner size={22} label="Загружаю календарь назначений" /></div>;
  }

  return (
    <div className="ncal nled" data-narrow={narrow ? 'true' : undefined}>
      {!narrow && (
        <aside className="ncal-side" aria-label="Обзор назначений">
          <div className="ncal-side-head">
            <h1>Заявки</h1>
            <Link className="nx-ghost nled-side-link" to={paths.leads}><Inbox size={15} aria-hidden="true" /> Лента</Link>
            <Link className="nx-icon-btn" to={paths.leadSettings} aria-label="Настройки распределения и источников" title="Настройки">
              <SlidersHorizontal size={17} />
            </Link>
          </div>
          <div className="nx-label nled-site-filter">Сайт
            <Select label="Сайт назначений" value={site} onChange={setSite} groups={[{ options: siteOptions }]} />
          </div>
          <MiniMonth month={anchor} selected={selected} events={events} onMonth={pickMiniMonth} onPick={pick} />
          <div className="ncal-side-agenda nx-scroll-y">
            <section className="ncal-agenda" aria-label={`Назначения на ${DATE_FORMAT.format(selected)}`}>
              <h3 className="ncal-agenda-head">{DATE_FORMAT.format(selected)}</h3>
              {selectedList.length === 0 ? (
                <p className="nled-side-empty">На этот день назначений нет.</p>
              ) : (
                <ul>
                  {selectedList.map((item) => (
                    <li key={item.id}>
                      <div className="nled-side-row" style={{ '--who': assignmentColor(item.userId) } as React.CSSProperties}>
                        <span className="nled-side-time">{item.startTime || 'весь день'}</span>
                        <span className="nled-side-main">
                          <span className="nled-side-name">
                            <Avatar name={item.userName} seed={item.userId} src={users[item.userId]?.avatar} person size={20} />
                            {item.userName}
                          </span>
                          <span className="nled-side-meta">{assignmentSiteLabel(sites, item.site)} · {item.startTime ? `${item.startTime}${item.endTime ? `–${item.endTime}` : ''}` : 'без времени'}</span>
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </aside>
      )}

      <main className="ncal-main" aria-label="Управление заявками: календарь назначений">
        <header className="ncal-bar nled-bar">
          <Link className="nx-icon-btn nled-back" to={paths.leads} aria-label="Назад к заявкам"><ChevronLeft size={20} /></Link>
          <h2 className="ncal-bar-title"><b>{title.main}</b><span>{title.sub}</span></h2>
          <div className="ncal-nav" aria-label="Навигация по календарю">
            <button type="button" className="nx-icon-btn" onClick={() => step(-1)} aria-label="Предыдущий период"><ChevronLeft size={17} /></button>
            <button type="button" className="nx-ghost ncal-today" onClick={goToday}>Сегодня</button>
            <button type="button" className="nx-icon-btn" onClick={() => step(1)} aria-label="Следующий период"><ChevronRight size={17} /></button>
          </div>
          <div className="nx-segment ncal-views" role="group" aria-label="Вид календаря">
            <button type="button" aria-pressed={view === 'week'} onClick={() => setView('week')}>Неделя</button>
            <button type="button" aria-pressed={view === 'month'} onClick={() => setView('month')}>Месяц</button>
          </div>
          <div className="nled-actions">
            {narrow && (
              <Select label="Сайт назначений" value={site} onChange={setSite} groups={[{ options: siteOptions }]} />
            )}
            <button type="button" className="nx-primary nled-create" onClick={() => openEditor()}>
              <Plus size={16} aria-hidden="true" /> Назначить
            </button>
            <button type="button" className="nx-ghost nled-cancel" onClick={() => setCanceling({ from, to, site: site || undefined })}>
              <CalendarX size={16} aria-hidden="true" /> Отменить
            </button>
            <Link className="nx-icon-btn nled-settings" to={paths.leadSettings} aria-label="Настройки распределения и источников" title="Настройки">
              <SlidersHorizontal size={17} />
            </Link>
          </div>
        </header>

        {listError ? (
          <div className="nx-state nled-state" data-tone="danger" role="alert">
            <AlertCircle size={24} aria-hidden="true" />
            <p>{listError}</p>
            <button type="button" className="nx-ghost" onClick={() => setRevision((value) => value + 1)}>Повторить</button>
          </div>
        ) : (
          <div className="nled-calendar" data-loading={loading ? 'true' : undefined} aria-busy={loading}>
            <AssignmentCalendar assignments={assignments} view={view} anchor={anchor} selected={selected} today={today}
              sites={sites} compact={narrow} onSelect={pick} onActivate={(day) => setDaySheet(dayIso(day))} onCreate={(day) => openEditor(day)} />
          </div>
        )}

        <p className="nled-legend">
          <span>{WEEKDAYS_FULL[weekdayIndex(selected)]}, {DATE_FORMAT.format(selected)}</span>
          <span>Назначений за период: {assignments.length}</span>
          <span>{MONTHS_GEN[anchor.getMonth()]} {anchor.getFullYear()}</span>
        </p>
      </main>

      {editor && (
        <LeadAssignmentEditor key={`${editor.start}:${editor.end || ''}:${editor.site || ''}`} management={management}
          initial={editor} onClose={() => setEditor(null)} onSaved={(count) => {
            setEditor(null);
            setRevision((value) => value + 1);
            showToast(count > 1 ? `Назначено человек: ${count}` : 'Назначение создано', 'success');
          }} />
      )}
      {canceling && (
        <LeadAssignmentCancel key={`${canceling.from}:${canceling.to}:${canceling.site || ''}`} management={management}
          initial={canceling} onClose={() => setCanceling(null)} onCanceled={(total) => {
            setCanceling(null);
            setRevision((value) => value + 1);
            showToast(total ? `Снято назначений: ${total}` : 'Назначений для отмены не было', total ? 'success' : 'info');
          }} />
      )}
      {daySheet && (
        <LeadDaySheet day={daySheet} assignments={assignments} sites={sites} onClose={() => setDaySheet(null)}
          onCreate={(day) => { setDaySheet(null); openEditor(day); }} />
      )}
    </div>
  );
}
