import { useState } from 'react';
import { CalendarDays, Check, Clock, Users } from 'lucide-react';
import { addDays, dayIso, parseLocal } from '@/features/calendar';
import { useChatStore } from '@/features/chat';
import { Avatar } from '@/shared/ui/Avatar';
import { DatePicker } from '@/shared/ui/DatePicker';
import { Sheet, type MenuAnchor } from '@/shared/ui/overlay';
import { Select } from '@/shared/ui/Select';
import { createLeadAssignments, type LeadManagement } from './api';

const DATE_FORMAT = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
const dateLabel = (value: string) => DATE_FORMAT.format(parseLocal(value));

interface Initial {
  start: string;
  end?: string;
  site?: string;
  startTime?: string | null;
  endTime?: string | null;
}

interface Props {
  management: LeadManagement;
  initial: Initial;
  onClose: () => void;
  onSaved: (count: number) => void;
}

/** Создание назначения: несколько человек, сайт, дни и — по желанию — время. */
export function LeadAssignmentEditor({ management, initial, onClose, onSaved }: Props) {
  const users = useChatStore((state) => state.users);
  const sources = Object.entries(management.sources);
  const [people, setPeople] = useState<string[]>([]);
  const [site, setSite] = useState(initial.site || sources[0]?.[0] || '');
  const [start, setStart] = useState(initial.start);
  const [end, setEnd] = useState(initial.end || initial.start);
  const [timed, setTimed] = useState(Boolean(initial.startTime));
  const [startTime, setStartTime] = useState(initial.startTime || '09:00');
  const [endTime, setEndTime] = useState(initial.endTime || '18:00');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const toggle = (id: string) => setPeople((current) => current.includes(id) ? current.filter((uid) => uid !== id) : [...current, id]);
  const invalidDates = Boolean(start && end && end < start);
  const invalidTime = timed && (!startTime || !endTime || endTime <= startTime);
  const valid = people.length > 0 && Boolean(site) && Boolean(start) && Boolean(end) && !invalidDates && !invalidTime;

  function setPeriod(mode: 'day' | 'week' | 'month') {
    const base = parseLocal(start);
    if (mode === 'day') { setEnd(start); return; }
    if (mode === 'week') { setEnd(dayIso(addDays(base, 6))); return; }
    setEnd(dayIso(new Date(base.getFullYear(), base.getMonth() + 1, 0)));
  }

  function submit() {
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    createLeadAssignments({
      site, userIds: people, start, end, startTime: timed ? startTime : null, endTime: timed ? endTime : null, kind: 'duty',
    }).then((result) => onSaved(result.assignments.length))
      .catch((reason: Error) => setError(reason.message))
      .finally(() => setBusy(false));
  }

  return (
    <Sheet title="Новое назначение" onClose={onClose} busy={busy}
      footer={<>
        <button type="button" className="nx-ghost" onClick={onClose} disabled={busy}>Отмена</button>
        <button type="button" className="nx-primary" onClick={submit} disabled={!valid || busy}>
          {busy ? 'Назначаю…' : people.length > 1 ? `Назначить · ${people.length}` : 'Назначить'}
        </button>
      </>}>
      <div className="nled-form">
        <section className="nled-form-block" aria-labelledby="assignment-people">
          <h3 id="assignment-people"><Users size={16} aria-hidden="true" /> Кто отвечает</h3>
          <div className="nled-people" role="group" aria-label="Сотрудники">
            {management.managers.map(({ id, name }) => {
              const checked = people.includes(id);
              return (
                <label key={id} className="nled-person" data-checked={checked || undefined}>
                  <input type="checkbox" checked={checked} onChange={() => toggle(id)} />
                  <Avatar name={name} seed={id} src={users[id]?.avatar} person size={24} />
                  <span>{name}</span>
                  {checked && <Check size={14} aria-hidden="true" />}
                </label>
              );
            })}
          </div>
          {!management.managers.length && <p className="nld-hint">Нет сотрудников с доступом к «Заявкам».</p>}
        </section>

        <section className="nled-form-block" aria-labelledby="assignment-site">
          <h3 id="assignment-site">Сайт</h3>
          <Select label="Сайт назначения" value={site} onChange={setSite} groups={[{ options: sources.map(([id, source]) => ({
            value: id, label: source.url.replace(/^https:\/\//, '') || source.label,
          })) }]} />
        </section>

        <section className="nled-form-block" aria-labelledby="assignment-dates">
          <h3 id="assignment-dates"><CalendarDays size={16} aria-hidden="true" /> Период</h3>
          <div className="nled-date-pair">
            <DateField label="Первый день" value={start} onChange={(value) => { setStart(value); if (end < value) setEnd(value); }} />
            <DateField label="Последний день" value={end} onChange={(value) => setEnd(value)} />
          </div>
          <div className="nled-quick" role="group" aria-label="Быстрый период">
            <button type="button" className="nx-ghost" onClick={() => setPeriod('day')}>День</button>
            <button type="button" className="nx-ghost" onClick={() => setPeriod('week')}>Неделя</button>
            <button type="button" className="nx-ghost" onClick={() => setPeriod('month')}>До конца месяца</button>
          </div>
          {invalidDates && <p className="nld-error" role="alert">Последний день не может быть раньше первого.</p>}
        </section>

        <section className="nled-form-block" aria-labelledby="assignment-time">
          <h3 id="assignment-time"><Clock size={16} aria-hidden="true" /> Время</h3>
          <label className="nled-checkbox">
            <input type="checkbox" checked={!timed} onChange={(event) => setTimed(!event.target.checked)} />
            Без времени — на весь день
          </label>
          {timed && (
            <div className="nled-date-pair">
              <label className="nx-label">С<input className="nx-field" type="time" value={startTime} aria-label="Время начала" onChange={(event) => setStartTime(event.target.value)} /></label>
              <label className="nx-label">До<input className="nx-field" type="time" value={endTime} aria-label="Время окончания" onChange={(event) => setEndTime(event.target.value)} /></label>
            </div>
          )}
          {invalidTime && <p className="nld-error" role="alert">Конец времени должен быть позже начала.</p>}
          <p className="nld-hint">Время помогает видеть смену в календаре; заявки распределяются по недельному графику дежурств.</p>
        </section>

        {error && <p className="nld-error" role="alert">{error}</p>}
      </div>
    </Sheet>
  );
}

function DateField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  return (
    <div className="nx-label">{label}
      <button type="button" className="nx-select" aria-label={label} aria-haspopup="menu" aria-expanded={Boolean(anchor)}
        onClick={(event) => setAnchor(anchor ? null : { element: event.currentTarget })}>
        <span>{value ? dateLabel(value) : 'Выберите день'}</span><CalendarDays size={16} aria-hidden="true" />
      </button>
      {anchor && <DatePicker anchor={anchor} value={value} onPick={(date) => { if (date) onChange(date); }} onClose={() => setAnchor(null)} />}
    </div>
  );
}
