import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { addDays, dayIso, MONTHS, monthGrid, parseLocal, startOfMonth, startOfWeek } from '@/features/calendar';
import { realtime } from '@/shared/realtime/realtime';
import { Spinner } from '@/shared/ui/Spinner';
import { listLeadAssignments, type Lead, type LeadAssignment, type LeadSettings } from './api';
import { AssignmentCalendar, type AssignmentMark } from './AssignmentCalendar';
import './leads.css';

/**
 * Календарь в карточке заявки: только просмотр. Показывает назначения по сайту
 * обращения вокруг его даты и подсвечивает день заявки (и желаемую дату, если она
 * записана в формате, который можно прочитать).
 */

type View = 'week' | 'month';

const MOSCOW_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' });
const TITLE_FORMAT = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long' });
const pad = (value: number) => String(value).padStart(2, '0');

function moscowDay(iso: string): string | null {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : MOSCOW_DAY.format(date);
}

function validIsoDay(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T12:00:00`);
  return Number.isNaN(date.getTime()) || dayIso(date) !== value ? null : value;
}

/** Желаемая дата из свободного текста заявки: «2026-12-15» или «15.12.2026». */
function desiredDay(raw?: string): string | null {
  const value = (raw || '').trim();
  const dotted = value.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (dotted) return validIsoDay(`${dotted[3]}-${pad(Number(dotted[2]))}-${pad(Number(dotted[1]))}`);
  return validIsoDay(value);
}

export function LeadCalendarTab({ lead, sites }: { lead: Lead; sites: LeadSettings['sources'] }) {
  const created = moscowDay(lead.createdAt);
  const start = created ? parseLocal(created) : new Date();
  const [view, setView] = useState<View>('month');
  const [anchor, setAnchor] = useState(() => startOfMonth(start));
  const [selected, setSelected] = useState(start);
  const [assignments, setAssignments] = useState<LeadAssignment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);

  useEffect(() => realtime.subscribe((event) => {
    if ((event as { type?: string }).type === 'leads_changed') setRevision((value) => value + 1);
  }), []);

  const range = useMemo(() => {
    if (view === 'week') {
      const monday = startOfWeek(anchor);
      return { from: monday, to: addDays(monday, 6) };
    }
    const grid = monthGrid(anchor);
    return { from: grid[0], to: grid[grid.length - 1] };
  }, [view, anchor]);
  const from = dayIso(range.from);
  const to = dayIso(range.to);
  // Сайт могли убрать из источников — тогда показываем все назначения, а не падаем на проверке.
  const site = sites[lead.site] ? lead.site : undefined;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    listLeadAssignments({ from, to, site }, controller.signal)
      .then((data) => setAssignments(data.assignments))
      .catch((reason: Error) => { if (!controller.signal.aborted) setError(reason.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [from, to, site, revision]);

  const marks = useMemo(() => {
    const result: AssignmentMark[] = [];
    if (created) result.push({ from: created, to: created, label: 'День заявки' });
    const desired = desiredDay(lead.fields.date);
    if (desired && desired !== created) result.push({ from: desired, to: desired, label: 'Желаемая дата' });
    return result;
  }, [created, lead.fields.date]);

  function step(direction: number) {
    if (view === 'week') { setAnchor(addDays(startOfWeek(anchor), direction * 7)); return; }
    setAnchor(new Date(anchor.getFullYear(), anchor.getMonth() + direction, 1));
  }

  function pick(day: Date) {
    setSelected(day);
    if (view === 'month' && (day.getMonth() !== anchor.getMonth() || day.getFullYear() !== anchor.getFullYear())) setAnchor(startOfMonth(day));
    if (view === 'week') setAnchor(startOfWeek(day));
  }

  const title = view === 'month'
    ? `${MONTHS[anchor.getMonth()]} ${anchor.getFullYear()}`
    : `${TITLE_FORMAT.format(startOfWeek(anchor))} — ${TITLE_FORMAT.format(addDays(startOfWeek(anchor), 6))}`;

  return (
    <section className="nled-tab" aria-label="Календарь назначений по заявке">
      <header className="nled-tab-bar">
        <h3>{title}</h3>
        <div className="ncal-nav">
          <button type="button" className="nx-icon-btn" onClick={() => step(-1)} aria-label="Предыдущий период"><ChevronLeft size={16} /></button>
          <button type="button" className="nx-icon-btn" onClick={() => step(1)} aria-label="Следующий период"><ChevronRight size={16} /></button>
        </div>
        <div className="nx-segment" role="group" aria-label="Вид календаря">
          <button type="button" aria-pressed={view === 'week'} onClick={() => setView('week')}>Неделя</button>
          <button type="button" aria-pressed={view === 'month'} onClick={() => setView('month')}>Месяц</button>
        </div>
      </header>
      <p className="nld-hint">
        Назначения по сайту «{sites[lead.site]?.label || lead.site}». Только просмотр: создать или отменить назначение можно в
        «Управлении заявками».
      </p>
      {error ? <p className="nld-error" role="alert">{error}</p> : loading ? <Spinner size={20} label="Загружаю назначения" /> : (
        <div className="nled-tab-calendar">
          <AssignmentCalendar assignments={assignments} view={view} anchor={anchor} selected={selected}
            today={MOSCOW_DAY.format(new Date())} sites={sites} marks={marks} readOnly onSelect={pick} onActivate={pick} />
        </div>
      )}
      <ul className="nled-tab-marks" aria-label="Пометки на календаре">
        {marks.map((mark) => (
          <li key={mark.label}>
            <span className="nled-mark">{mark.label}</span>
            {TITLE_FORMAT.format(parseLocal(mark.from))}
          </li>
        ))}
      </ul>
    </section>
  );
}
