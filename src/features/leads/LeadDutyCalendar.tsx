import { useState, type KeyboardEvent } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { addDays, dayIso, monthGrid, MONTHS, parseLocal, startOfWeek, WEEKDAYS } from '@/features/calendar';
import { DatePicker } from '@/shared/ui/DatePicker';
import type { MenuAnchor } from '@/shared/ui/overlay';
import { LeadPersonSelect } from './LeadPersonSelect';
import type { DutyAbsence, LeadManagement } from './api';
// Стили календаря переиспользуются как есть; отдельной публичной копии CSS не заводим.
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import '@/features/calendar/calendar.css';

const ABSENCE_LABEL = { vacation: 'Отпуск', sick: 'Больничный' } as const;
const DATE_FORMAT = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
const RANGE_FORMAT = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' });
const dateLabel = (date: string) => DATE_FORMAT.format(parseLocal(date));
const rangeLabel = (start: string, end: string) => RANGE_FORMAT.formatRange(parseLocal(start), parseLocal(end));
const applies = (absence: DutyAbsence, day: string) => absence.start <= day && day <= absence.end;

interface Props {
  duty: Record<string, string>;
  absences: DutyAbsence[];
  today: string;
  managers: LeadManagement['managers'];
  disabled: boolean;
  onDutyChange: (duty: Record<string, string>) => void;
  onAbsencesChange: (absences: DutyAbsence[]) => void;
}

export function LeadDutyCalendar({ duty, absences, today, managers, disabled, onDutyChange, onAbsencesChange }: Props) {
  const [selected, setSelected] = useState(today);
  const [month, setMonth] = useState(() => parseLocal(today));
  const [editing, setEditing] = useState<DutyAbsence | null>(null);
  const [error, setError] = useState('');
  const days = monthGrid(month);
  const first = dayIso(new Date(month.getFullYear(), month.getMonth(), 1));
  const last = dayIso(new Date(month.getFullYear(), month.getMonth() + 1, 0));
  const absentThisMonth = absences.filter((item) => item.start <= last && item.end >= first).sort((a, b) => a.start.localeCompare(b.start));
  const personName = (id?: string | null) => managers.find((person) => person.id === id)?.name;
  const monday = dayIso(startOfWeek(parseLocal(selected)));
  const sunday = dayIso(addDays(parseLocal(monday), 6));

  function schedule(day: string, week: string) {
    const planned = duty[week];
    const absent = absences.find((item) => item.userId === planned && applies(item, day));
    const person = absent ? absent.substituteId : planned;
    const name = person && !absences.some((item) => item.userId === person && applies(item, day)) ? personName(person) : undefined;
    return { planned, name, absent };
  }

  function moveMonth(delta: number) {
    const date = new Date(month.getFullYear(), month.getMonth() + delta, 1);
    setMonth(date);
    setSelected(dayIso(date));
  }

  function pick(day: Date) {
    setSelected(dayIso(day));
    if (day.getMonth() !== month.getMonth() || day.getFullYear() !== month.getFullYear()) setMonth(day);
  }

  function navigateDay(event: KeyboardEvent<HTMLButtonElement>, day: Date) {
    const steps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    const offset = steps[event.key];
    if (offset === undefined) return;
    event.preventDefault();
    const next = addDays(day, offset);
    pick(next);
    const grid = event.currentTarget.closest('.ncal-month-grid');
    requestAnimationFrame(() => grid?.querySelector<HTMLButtonElement>(`[data-day="${dayIso(next)}"]`)?.focus());
  }

  const selectedSchedule = schedule(selected, monday);

  function newAbsence() {
    setError('');
    setEditing({ id: crypto.randomUUID(), userId: selectedSchedule.planned || '', substituteId: null, kind: 'vacation', start: selected, end: selected });
  }

  function saveAbsence() {
    if (!editing?.userId) return;
    if (editing.end < editing.start) { setError('Дата окончания должна быть не раньше начала.'); return; }
    if (absences.some((entry) => entry.id !== editing.id && entry.userId === editing.userId &&
      entry.start <= editing.end && entry.end >= editing.start)) {
      setError('У сотрудника уже есть отсутствие в эти даты.');
      return;
    }
    onAbsencesChange([...absences.filter((entry) => entry.id !== editing.id), editing]);
    setEditing(null);
    setError('');
  }

  return (
    <section className="nld-panel nld-duty" aria-labelledby="duty-heading">
      <div className="nld-panel-head">
        <div><h2 id="duty-heading">Календарь дежурств</h2><p className="nld-hint">Московское время. Выберите день, чтобы назначить дежурного на его неделю.</p></div>
        <div className="nld-inline nld-month-controls">
          <button type="button" className="nx-icon-btn" aria-label="Предыдущий месяц" onClick={() => moveMonth(-1)}><ChevronLeft size={16} /></button>
          <strong aria-live="polite">{MONTHS[month.getMonth()]} {month.getFullYear()}</strong>
          <button type="button" className="nx-icon-btn" aria-label="Следующий месяц" onClick={() => moveMonth(1)}><ChevronRight size={16} /></button>
          <button type="button" className="nx-ghost" onClick={() => { setMonth(parseLocal(today)); setSelected(today); }}>Сегодня</button>
        </div>
      </div>
      <div className="nld-duty-body">
      <div className="ncal-month nld-duty-month">
        <div className="ncal-month-wd" aria-hidden="true">{WEEKDAYS.map((day, i) => <span key={day} data-weekend={i >= 5 || undefined}>{day}</span>)}</div>
        <div className="ncal-month-grid" role="group" aria-label="Дни месяца">
          {days.map((date, index) => {
            const day = dayIso(date);
            const { name, absent } = schedule(day, dayIso(startOfWeek(date)));
            const description = absent ? (name ? `Замена: ${name}` : 'Без замены') : (name || 'Дежурный не назначен');
            return (
              <button key={day} className="ncal-cell nld-duty-day" type="button"
                data-day={day} data-out={date.getMonth() !== month.getMonth() || undefined}
                data-weekend={index % 7 >= 5 || undefined} data-selected={day === selected || undefined}
                data-today={day === today || undefined} aria-current={day === today ? 'date' : undefined}
                aria-pressed={day === selected} aria-label={`${dateLabel(day)} · ${description}`}
                tabIndex={day === selected ? 0 : -1} onClick={() => pick(date)} onKeyDown={(event) => navigateDay(event, date)}>
                <span className="ncal-cell-num">{date.getDate()}</span>
                {(name || absent) && <span className="nld-duty-person" data-state={absent ? (name ? 'substitute' : 'uncovered') : 'scheduled'} title={description}>
                  <span className="nld-duty-dot" aria-hidden="true" /><span className="nld-duty-person-name">{description}</span>
                </span>}
              </button>
            );
          })}
        </div>
        <ul className="nld-duty-legend" aria-label="Обозначения календаря">
          <li data-state="scheduled"><span className="nld-duty-dot" aria-hidden="true" /> Дежурство</li>
          <li data-state="substitute"><span className="nld-duty-dot" aria-hidden="true" /> Замена</li>
          <li data-state="uncovered"><span className="nld-duty-dot" aria-hidden="true" /> Без замены</li>
        </ul>
      </div>
      <aside className="nld-duty-inspector" aria-label="Настройки календаря">
      <div className="nld-duty-selected">
        <div><h3>{dateLabel(selected)}</h3>
          <p className="nld-hint">{selectedSchedule.absent ?
            `${personName(selectedSchedule.planned) || 'Дежурный'} · ${ABSENCE_LABEL[selectedSchedule.absent.kind].toLowerCase()} · ${selectedSchedule.name ? `замена: ${selectedSchedule.name}` : 'без замены'}` :
            (selectedSchedule.name || 'Дежурный не назначен')}</p>
        </div>
        <div className="nx-label">Дежурный на неделю {rangeLabel(monday, sunday)}
          <LeadPersonSelect label="Дежурный на выбранную неделю" value={duty[monday] || ''} disabled={disabled}
            emptyLabel="Дежурный не назначен" unavailable="Сотрудник без доступа" people={managers} onChange={(value) => {
              const next = { ...duty };
              if (value) next[monday] = value; else delete next[monday];
              onDutyChange(next);
            }} />
        </div>
      </div>
      <div className="nld-duty-absences">
        <div className="nld-panel-head">
          <div><h3>Отпуска и больничные</h3><p className="nld-hint">Учитываются по всем источникам. В очереди сотрудник пропускается. В графике на его место встаёт указанная замена.</p></div>
          <button type="button" className="nx-ghost" disabled={disabled || Boolean(editing)} onClick={newAbsence}><Plus size={16} aria-hidden="true" /> Добавить отсутствие</button>
        </div>
        {absentThisMonth.length === 0 && !editing && <p className="nld-hint">На этот месяц отсутствий нет.</p>}
        {absentThisMonth.length > 0 && <ul className="nld-absence-list">
          {absentThisMonth.map((item) => <li key={item.id}>
            <div><strong>{personName(item.userId) || 'Сотрудник без доступа'}</strong>
              <p className="nld-hint">{ABSENCE_LABEL[item.kind]} · {rangeLabel(item.start, item.end)} · {personName(item.substituteId) ? `Замена: ${personName(item.substituteId)}` : 'Без замены'}</p>
            </div>
            <button type="button" className="nx-ghost" aria-label={`Изменить отсутствие: ${personName(item.userId) || 'сотрудник'}, ${rangeLabel(item.start, item.end)}`} disabled={disabled || Boolean(editing)}
              onClick={() => { setEditing(item); setError(''); }}>Изменить</button>
          </li>)}
        </ul>}
        {editing && <div className="nld-absence-edit" role="group" aria-label="Настройка отсутствия">
          <div className="nx-segment" role="group" aria-label="Причина отсутствия">
            {Object.entries(ABSENCE_LABEL).map(([kind, label]) => <button key={kind} type="button" disabled={disabled} aria-pressed={editing.kind === kind}
              onClick={() => setEditing({ ...editing, kind: kind as DutyAbsence['kind'] })}>{label}</button>)}
          </div>
          <div className="nld-absence-fields">
            <div className="nx-label">Кого не будет
              <LeadPersonSelect label="Отсутствующий сотрудник" value={editing.userId} people={managers} disabled={disabled}
                placeholder="Выберите сотрудника" unavailable="Сотрудник без доступа" onChange={(value) =>
                  setEditing({ ...editing, userId: value, substituteId: value === editing.substituteId ? null : editing.substituteId })} />
            </div>
            <div className="nx-label">Кто заменит
              <LeadPersonSelect label="Сотрудник на замену" value={editing.substituteId || ''} people={managers.filter((person) => person.id !== editing.userId)}
                emptyLabel="Без замены" unavailable="Сотрудник без доступа" disabled={disabled}
                onChange={(value) => setEditing({ ...editing, substituteId: value || null })} />
            </div>
            <CalendarDateField label="Первый день отсутствия" value={editing.start} disabled={disabled}
              onChange={(start) => setEditing({ ...editing, start, end: editing.end < start ? start : editing.end })} />
            <CalendarDateField label="Последний день отсутствия" value={editing.end} disabled={disabled}
              onChange={(end) => setEditing({ ...editing, end })} />
          </div>
          {error && <p className="nld-error" role="alert">{error}</p>}
          <div className="nld-inline">
            <button type="button" className="nx-ghost" onClick={() => { setEditing(null); setError(''); }}>Отмена</button>
            {absences.some((item) => item.id === editing.id) && <button type="button" className="nx-ghost nld-remove" disabled={disabled}
              onClick={() => { onAbsencesChange(absences.filter((item) => item.id !== editing.id)); setEditing(null); }}>Убрать отсутствие</button>}
            <button type="button" className="nx-ghost" disabled={disabled || !editing.userId} onClick={saveAbsence}>Применить</button>
          </div>
        </div>}
      </div>
      </aside>
      </div>
    </section>
  );
}

function CalendarDateField({ label, value, onChange, disabled }: { label: string; value: string; onChange: (value: string) => void; disabled: boolean }) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  return (
    <div className="nx-label">{label}
      <button type="button" className="nx-select" disabled={disabled} aria-label={label} aria-haspopup="menu" aria-expanded={Boolean(anchor)}
        onClick={(event) => setAnchor(anchor ? null : { element: event.currentTarget })}>
        <span>{dateLabel(value)}</span><CalendarDays size={16} aria-hidden="true" />
      </button>
      {anchor && <DatePicker anchor={anchor} value={value} onPick={(date) => { if (date) onChange(date); }} onClose={() => setAnchor(null)} />}
    </div>
  );
}
