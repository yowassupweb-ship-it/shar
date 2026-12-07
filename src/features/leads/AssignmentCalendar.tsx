import { useMemo, useRef, type CSSProperties, type KeyboardEvent } from 'react';
import { CalendarDays } from 'lucide-react';
import {
  addDays, dayIso, MONTHS, MONTHS_GEN, monthGrid, startOfWeek, WEEKDAYS, weekdayIndex, type CalEvent,
} from '@/features/calendar';
import type { LeadAssignment } from './api';
// Сетка, ячейки и подписи — те же, что в «Календаре»: отдельную копию стилей не заводим.
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import '@/features/calendar/calendar.css';

/** Подсветка дня или периода в календаре (например, день заявки в карточке обращения). */
export interface AssignmentMark {
  from: string;
  to: string;
  label: string;
}

interface Props {
  assignments: LeadAssignment[];
  view: 'week' | 'month';
  anchor: Date;
  selected: Date;
  today: string;
  sites: Record<string, { label: string; url?: string }>;
  compact?: boolean;
  marks?: AssignmentMark[];
  readOnly?: boolean;
  onSelect: (day: Date) => void;
  /** Enter по дню: открыть день (в режиме просмотра — просто выбрать). */
  onActivate: (day: Date) => void;
  /** Двойной щелчок по дню или кнопка «Назначить»: создать назначение. */
  onCreate?: (day: string) => void;
}

const NOTE_COLORS = ['blue', 'green', 'orange', 'red', 'purple', 'cyan', 'yellow', 'gray'] as const;
const DATE_FORMAT = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long' });
const FULL_FORMAT = new Intl.DateTimeFormat('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });

/** Цвет человека — из палитры темы, один и тот же при каждом показе. */
export function assignmentColorName(userId: string): (typeof NOTE_COLORS)[number] {
  let hash = 0;
  for (let i = 0; i < userId.length; i += 1) hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  return NOTE_COLORS[Math.abs(hash) % NOTE_COLORS.length];
}

export const assignmentColor = (userId: string) => `var(--note-${assignmentColorName(userId)})`;

/**
 * Назначения как события календаря — для мини-месяца и списка дня, где уже есть
 * готовая раскладка «день → диапазон». Время здесь не важно: назначение бывает без него.
 */
export function assignmentEvents(assignments: LeadAssignment[], sites: Props['sites']): CalEvent[] {
  return assignments.map((item) => ({
    id: item.id, title: item.userName, start: `${item.start}T00:00:00`, end: `${item.end}T00:00:00`,
    allDay: true, location: sites[item.site]?.label || item.site, color: assignmentColorName(item.userId),
    participants: [], sharedWithAll: false, sharedDepartments: [], participantsCanEdit: false,
    createdBy: 'lead-assignments',
  }));
}

export const assignmentSiteLabel = (sites: Props['sites'], site: string) => sites[site]?.label || site;

const assignmentTime = (item: LeadAssignment) =>
  item.startTime ? `${item.startTime}${item.endTime ? `–${item.endTime}` : ''}` : 'весь день';

const onDay = (item: LeadAssignment, day: string) => item.start <= day && day <= item.end;

const byTime = (a: LeadAssignment, b: LeadAssignment) =>
  (a.startTime || '').localeCompare(b.startTime || '') || a.userName.localeCompare(b.userName, 'ru');

const describe = (item: LeadAssignment, sites: Props['sites']) =>
  `${item.userName} · ${assignmentSiteLabel(sites, item.site)} · ${assignmentTime(item)}`;

export function AssignmentCalendar({
  assignments, view, anchor, selected, today, sites, compact, marks = [], readOnly, onSelect, onActivate, onCreate,
}: Props) {
  const root = useRef<HTMLDivElement>(null);
  const selectedKey = dayIso(selected);

  const days = useMemo(
    () => (view === 'month' ? monthGrid(anchor) : Array.from({ length: 7 }, (_, i) => addDays(startOfWeek(anchor), i))),
    [view, anchor],
  );
  const perDay = useMemo(() => days.map((date) => {
    const key = dayIso(date);
    return assignments.filter((item) => onDay(item, key)).sort(byTime);
  }), [days, assignments]);

  const marksOf = (key: string) => marks.filter((mark) => mark.from <= key && key <= mark.to);

  // Стрелки ходят по дням, Enter открывает день: так календарём можно пользоваться без мыши.
  function navigate(event: KeyboardEvent<HTMLElement>, date: Date) {
    if (event.key === 'Enter') {
      event.preventDefault();
      onActivate(date);
      return;
    }
    const steps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    const offset = steps[event.key];
    if (offset === undefined) return;
    event.preventDefault();
    const next = addDays(date, offset);
    onSelect(next);
    requestAnimationFrame(() => {
      root.current?.querySelector<HTMLElement>(`[data-cal-day="${dayIso(next)}"]`)?.focus();
    });
  }

  if (view === 'week') {
    return (
      <div ref={root} className="nled-week" data-compact={compact ? 'true' : undefined} data-readonly={readOnly ? 'true' : undefined}>
        {days.map((date) => {
          const key = dayIso(date);
          const list = perDay[days.indexOf(date)];
          const dayMarks = marksOf(key);
          return (
            <section key={key} className="nled-week-col" data-today={key === today || undefined}
              data-selected={key === selectedKey || undefined} data-mark={dayMarks.length ? 'true' : undefined}>
              <button type="button" className="nled-week-head" data-cal-day={key} tabIndex={key === selectedKey ? 0 : -1}
                aria-pressed={key === selectedKey}
                aria-label={`${FULL_FORMAT.format(date)}${list.length ? `, назначений: ${list.length}` : ', назначений нет'}${dayMarks.length ? `. ${dayMarks.map((m) => m.label).join(', ')}` : ''}`}
                onClick={() => onSelect(date)} onDoubleClick={() => !readOnly && onCreate?.(key)}
                onKeyDown={(event) => navigate(event, date)}>
                <span className="nled-week-wd">{WEEKDAYS[weekdayIndex(date)]}</span>
                <span className="nled-week-num">{date.getDate()}</span>
                <span className="nled-week-month">{MONTHS_GEN[date.getMonth()]}</span>
              </button>
              {dayMarks.map((mark) => <span key={mark.label} className="nled-mark">{mark.label}</span>)}
              <div className="nled-week-body nx-scroll-y">
                {list.map((item) => (
                  <article key={item.id} className="nled-shift" style={{ '--who': assignmentColor(item.userId) } as CSSProperties}
                    title={describe(item, sites)}>
                    <span className="nled-shift-name">{item.userName}</span>
                    <span className="nled-shift-meta">{assignmentSiteLabel(sites, item.site)} · {assignmentTime(item)}</span>
                    {item.legacy && <span className="nled-shift-note">недельный график</span>}
                  </article>
                ))}
                {!list.length && <p className="nled-week-empty">Свободно</p>}
                {!readOnly && (
                  <button type="button" className="nled-add" onClick={() => onCreate?.(key)} aria-label={`Назначить на ${DATE_FORMAT.format(date)}`}>
                    <CalendarDays size={14} aria-hidden="true" /> Назначить
                  </button>
                )}
              </div>
            </section>
          );
        })}
      </div>
    );
  }

  const weeks = days.length / 7;
  return (
    <div ref={root} className="ncal-month nled-month" data-compact={compact ? 'true' : undefined}
      data-readonly={readOnly ? 'true' : undefined} style={{ '--weeks': weeks } as CSSProperties}>
      <div className="ncal-month-wd" aria-hidden="true">
        {WEEKDAYS.map((day, index) => <span key={day} data-weekend={index >= 5 ? 'true' : undefined}>{day}</span>)}
      </div>
      <div className="ncal-month-grid" role="group" aria-label={`Дни: ${MONTHS[anchor.getMonth()]} ${anchor.getFullYear()}`}>
        {days.map((date) => {
          const key = dayIso(date);
          const list = perDay[days.indexOf(date)];
          const dayMarks = marksOf(key);
          return (
            <button key={key} type="button" className="ncal-cell nled-cell" data-cal-day={key}
              tabIndex={key === selectedKey ? 0 : -1} aria-pressed={key === selectedKey}
              data-out={date.getMonth() !== anchor.getMonth() || undefined}
              data-weekend={weekdayIndex(date) >= 5 || undefined}
              data-today={key === today || undefined} data-mark={dayMarks.length ? 'true' : undefined}
              aria-label={`${FULL_FORMAT.format(date)}${list.length ? `, назначений: ${list.length}` : ', назначений нет'}${dayMarks.length ? `. ${dayMarks.map((m) => m.label).join(', ')}` : ''}`}
              title={dayMarks.map((m) => m.label).join(' · ') || undefined}
              onClick={() => onSelect(date)} onDoubleClick={() => !readOnly && onCreate?.(key)}
              onKeyDown={(event) => navigate(event, date)}>
              <span className="ncal-cell-num">{date.getDate()}</span>
              {dayMarks.length > 0 && <span className="nled-mark">{dayMarks[0].label}</span>}
              {list.length > 0 && (
                <span className="nled-dots" aria-hidden="true">
                  {list.slice(0, 4).map((item) => <i key={item.id} style={{ '--who': assignmentColor(item.userId) } as CSSProperties} />)}
                </span>
              )}
              <span className="ncal-cell-events nled-cell-list">
                {list.slice(0, 3).map((item) => (
                  <span key={item.id} className="nled-chip" style={{ '--who': assignmentColor(item.userId) } as CSSProperties}>
                    <span className="nled-chip-time">{item.startTime || '—'}</span>
                    <span className="nled-chip-name">{item.userName}</span>
                    <span className="nled-chip-site">{assignmentSiteLabel(sites, item.site)}</span>
                  </span>
                ))}
                {list.length > 3 && <span className="nled-more">ещё {list.length - 3}</span>}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
