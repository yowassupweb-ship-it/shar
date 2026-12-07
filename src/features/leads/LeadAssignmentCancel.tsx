import { useEffect, useState } from 'react';
import { CalendarX, Users } from 'lucide-react';
import { addDays, dayIso, parseLocal, startOfWeek } from '@/features/calendar';
import { askConfirm, Sheet } from '@/shared/ui/overlay';
import { Select } from '@/shared/ui/Select';
import { Spinner } from '@/shared/ui/Spinner';
import { cancelLeadAssignments, listLeadAssignments, type LeadManagement } from './api';
import { LeadDateField } from './LeadDateField';
import { LeadPersonSelect } from './LeadPersonSelect';

interface Props {
  management: LeadManagement;
  initial: { from: string; to: string; site?: string };
  onClose: () => void;
  onCanceled: (total: number) => void;
}

/**
 * Массовая отмена: человек + период. Снимаем только дни внутри периода — назначение
 * «на месяц» при отмене одной недели остаётся на остальные дни.
 */
export function LeadAssignmentCancel({ management, initial, onClose, onCanceled }: Props) {
  const [userId, setUserId] = useState('');
  const [site, setSite] = useState(initial.site || '');
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [count, setCount] = useState<{ total: number; legacy: number } | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const invalid = Boolean(from && to && to < from);
  const sites = Object.entries(management.sources);
  const personName = management.managers.find((person) => person.id === userId)?.name;

  useEffect(() => {
    if (!userId || invalid) { setCount(null); return undefined; }
    const controller = new AbortController();
    setCount(null);
    const timer = window.setTimeout(() => {
      setChecking(true);
      listLeadAssignments({ from, to, site: site || undefined }, controller.signal)
        .then((data) => {
          const own = data.assignments.filter((item) => item.userId === userId);
          setCount({ total: own.length, legacy: own.filter((item) => item.legacy).length });
        })
        .catch(() => { if (!controller.signal.aborted) setCount(null); })
        .finally(() => { if (!controller.signal.aborted) setChecking(false); });
    }, 200);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [userId, from, to, site, invalid]);

  function setPeriod(mode: 'week' | 'month') {
    const base = parseLocal(from);
    if (mode === 'week') {
      const monday = startOfWeek(base);
      setFrom(dayIso(monday));
      setTo(dayIso(addDays(monday, 6)));
      return;
    }
    setFrom(dayIso(new Date(base.getFullYear(), base.getMonth(), 1)));
    setTo(dayIso(new Date(base.getFullYear(), base.getMonth() + 1, 0)));
  }

  async function submit() {
    if (!userId) { setError('Выберите сотрудника'); return; }
    if (invalid) { setError('Конец периода не может быть раньше начала'); return; }
    if (!count?.total) return;
    const ok = await askConfirm({
      title: 'Снять назначения?',
      text: `${personName || 'Сотрудник'}: ${count.total} ${count.total === 1 ? 'назначение' : 'назначений'} за выбранный период.${count.legacy ? ' Недельный график дежурств тоже очистится.' : ''}`,
      confirm: 'Снять', tone: 'danger',
    });
    if (!ok) return;
    setBusy(true);
    setError('');
    cancelLeadAssignments({ userId, from, to, site: site || undefined })
      .then((result) => onCanceled(result.total))
      .catch((reason: Error) => setError(reason.message))
      .finally(() => setBusy(false));
  }

  return (
    <Sheet title="Отменить назначения" onClose={onClose} busy={busy}
      footer={<>
        <button type="button" className="nx-ghost" onClick={onClose} disabled={busy}>Отмена</button>
        <button type="button" className="nx-primary" data-tone="danger" onClick={() => void submit()} disabled={busy || checking || !userId || invalid || !count?.total}>
          {busy ? 'Снимаю…' : 'Снять назначения'}
        </button>
      </>}>
      <div className="nled-form">
        <section className="nled-form-block" aria-labelledby="cancel-person">
          <h3 id="cancel-person"><Users size={16} aria-hidden="true" /> Чьи назначения</h3>
          <LeadPersonSelect label="Сотрудник для отмены" value={userId} people={management.managers}
            placeholder="Выберите сотрудника" disabled={busy} onChange={setUserId} />
        </section>

        <section className="nled-form-block" aria-labelledby="cancel-site">
          <h3 id="cancel-site">Сайт</h3>
          <Select label="Сайт для отмены" value={site} onChange={setSite} groups={[{ options: [
            { value: '', label: 'Все сайты' },
            ...sites.map(([id, source]) => ({ value: id, label: source.url.replace(/^https:\/\//, '') || source.label })),
          ] }]} />
        </section>

        <section className="nled-form-block" aria-labelledby="cancel-period">
          <h3 id="cancel-period"><CalendarX size={16} aria-hidden="true" /> Период</h3>
          <div className="nled-date-pair">
            <LeadDateField label="Первый день" value={from} disabled={busy} onChange={(value) => { setFrom(value); if (to < value) setTo(value); }} />
            <LeadDateField label="Последний день" value={to} disabled={busy} onChange={setTo} />
          </div>
          <div className="nled-quick" role="group" aria-label="Быстрый период">
            <button type="button" className="nx-ghost" disabled={busy} onClick={() => setPeriod('week')}>Неделя</button>
            <button type="button" className="nx-ghost" disabled={busy} onClick={() => setPeriod('month')}>Месяц</button>
          </div>
          {invalid && <p className="nld-error" role="alert">Последний день не может быть раньше первого.</p>}
        </section>

        <div className="nled-preview" role="status" aria-live="polite">
          {!userId ? 'Выберите человека, чтобы увидеть, что будет снято.'
            : checking ? <Spinner size={16} label="Проверяю назначения" />
              : count?.total ? <>
                <strong>{count.total}</strong> {count.total === 1 ? 'назначение' : 'назначений'} попадёт в отмену.
                {count.legacy > 0 && <span> Из них {count.legacy} — недельный график дежурств.</span>}
              </> : 'В этом периоде у сотрудника назначений нет.'}
        </div>

        {error && <p className="nld-error" role="alert">{error}</p>}
      </div>
    </Sheet>
  );
}
