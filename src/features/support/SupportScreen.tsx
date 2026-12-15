import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  AlertCircle, Archive, Check, ChevronLeft, Hand, Plus, RotateCcw, SlidersHorizontal,
} from 'lucide-react';
import { paths } from '@/shared/navigation/routes';
import { realtime } from '@/shared/realtime/realtime';
import { ToolSupport } from '@/shared/ui/ToolGlyphs';
import { SearchField } from '@/shared/ui/SearchField';
import { Select } from '@/shared/ui/Select';
import { Spinner } from '@/shared/ui/Spinner';
import { showToast } from '@/shared/ui/Toast';
import {
  formatTicketDate, listSupportTickets, loadSupportMeta, updateSupportTicket,
  type SupportCategoryId, type SupportList, type SupportMeta, type SupportPriority, type SupportScope,
  type SupportStatus, type SupportTicket, type SupportTicketChange,
} from './api';
import CreateTicketSheet from './CreateTicketSheet';
import AssigneesSheet from './AssigneesSheet';
import './support.css';

const FILTERS: { id: SupportStatus | ''; label: string }[] = [
  { id: '', label: 'Все' },
  { id: 'new', label: 'Новые' },
  { id: 'in_progress', label: 'В работе' },
  { id: 'resolved', label: 'Решено' },
  { id: 'closed', label: 'Закрыты' },
];
const SCOPES: { value: SupportScope; label: string }[] = [
  { value: '', label: 'Все обращения' },
  { value: 'mine', label: 'Мои обращения' },
  { value: 'unassigned', label: 'Без исполнителя' },
];

const statusTone = (status: SupportStatus) =>
  status === 'new' ? 'accent' : status === 'in_progress' ? 'warn' : status === 'resolved' ? 'ok' : undefined;
const priorityTone = (priority: SupportPriority) =>
  priority === 'urgent' ? 'danger' : priority === 'high' ? 'warn' : undefined;

export default function SupportScreen() {
  const [params, setParams] = useSearchParams();
  const selectedId = params.get('ticket');
  const [meta, setMeta] = useState<SupportMeta | null>(null);
  const [metaError, setMetaError] = useState('');
  const [data, setData] = useState<SupportList | null>(null);
  const [listError, setListError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [q, setQ] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [assigneesOpen, setAssigneesOpen] = useState(false);

  const refresh = () => setRevision((n) => n + 1);

  useEffect(() => {
    const controller = new AbortController();
    loadSupportMeta(controller.signal)
      .then((value) => { setMeta(value); setMetaError(''); })
      .catch((e: Error) => { if (!controller.signal.aborted) setMetaError(e.message); });
    return () => controller.abort();
  }, [revision]);

  useEffect(() => realtime.subscribe((event) => {
    if ((event as { type?: string }).type === 'support_changed') setRevision((n) => n + 1);
  }), []);

  const rawStatus = params.get('status') || '';
  const status = (FILTERS.some((f) => f.id === rawStatus) ? rawStatus : '') as SupportStatus | '';
  const rawScope = params.get('scope') || '';
  const scope = (SCOPES.some((s) => s.value === rawScope) ? rawScope : '') as SupportScope;
  const rawCategory = params.get('category') || '';
  const category = (meta?.categories.some((c) => c.id === rawCategory) ? rawCategory : '') as SupportCategoryId | '';
  const rawPriority = params.get('priority') || '';
  const priority = (meta?.priorities.some((p) => p.id === rawPriority) ? rawPriority : '') as SupportPriority | '';

  useEffect(() => {
    if (!meta?.ready) {
      setData(null);
      setLoading(false);
      return undefined;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      setListError('');
      listSupportTickets({ status, category, priority, scope, q }, controller.signal)
        .then(setData)
        .catch((e: Error) => { if (!controller.signal.aborted) setListError(e.message); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, q ? 200 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [meta?.ready, status, category, priority, scope, q, revision]);

  const current = selectedId ? data?.tickets.find((ticket) => String(ticket.id) === selectedId) || null : null;

  function filterBy(key: 'status' | 'category' | 'priority' | 'scope', value: string) {
    setParams((previous) => {
      if (value) previous.set(key, value); else previous.delete(key);
      previous.delete('ticket');
      return previous;
    }, { replace: true });
  }

  function clearSelection() {
    setParams((previous) => { previous.delete('ticket'); return previous; }, { replace: true });
  }

  function onSearch(value: string) {
    setQ(value);
    if (selectedId) clearSelection();
  }

  function update(ticket: SupportTicket, change: SupportTicketChange) {
    if (busy) return;
    setBusy(true);
    updateSupportTicket(ticket.id, change)
      .then(({ ticket: updated }) => {
        setData((existing) => (existing ? {
          ...existing,
          tickets: existing.tickets.map((item) => (item.id === updated.id ? updated : item)),
        } : existing));
        setRevision((n) => n + 1);
      })
      .catch((e: Error) => showToast(e.message, 'error'))
      .finally(() => setBusy(false));
  }

  function handleCreated(ticket: SupportTicket) {
    setCreateOpen(false);
    setQ('');
    setParams({ ticket: String(ticket.id) }, { replace: true });
    setRevision((n) => n + 1);
    showToast(`Обращение #${ticket.id} создано`, 'success');
  }

  function handleAssigneesSaved(saved: SupportMeta) {
    setMeta(saved);
    // Открытые обращения категории уже переназначены на сервере — показываем сразу, не ждём перезагрузки списка.
    setData((existing) => {
      if (!existing) return existing;
      const byCategory = new Map(saved.categories.map((category) => [category.id, category]));
      return {
        ...existing,
        tickets: existing.tickets.map((ticket) => {
          if (ticket.status !== 'new' && ticket.status !== 'in_progress') return ticket;
          const category = byCategory.get(ticket.category);
          if (!category) return ticket;
          return { ...ticket, assigneeId: category.assigneeId, assigneeName: category.assigneeName || '' };
        }),
      };
    });
    setAssigneesOpen(false);
    setRevision((n) => n + 1);
  }

  const ready = Boolean(meta?.ready);

  return (
    <div className="nx-page nx-scroll-y">
      <div className="nx-page-inner" data-wide="">
        <header className="nx-page-head">
          <Link className="nx-icon-btn nx-page-back" aria-label="Назад в «Ещё»" to={paths.more}><ChevronLeft size={20} /></Link>
          <h1>Техподдержка</h1>
          {ready && (
            <div className="nx-page-tools nsp-head-tools">
              <button type="button" className="nx-ghost" onClick={() => setAssigneesOpen(true)}>
                <SlidersHorizontal size={15} aria-hidden="true" /> Исполнители
              </button>
              <button type="button" className="nx-primary" onClick={() => setCreateOpen(true)}>
                <Plus size={16} aria-hidden="true" /> Новое обращение
              </button>
            </div>
          )}
        </header>

        {metaError ? (
          <div className="nx-state" data-tone="danger" role="alert">
            <AlertCircle size={26} aria-hidden="true" />
            <p>{metaError}</p>
            <button type="button" className="nx-ghost" onClick={refresh}>Повторить</button>
          </div>
        ) : !meta ? (
          <div className="nx-state"><Spinner size={22} label="Загружаю техподдержку" /></div>
        ) : !meta.ready ? (
          <div className="nx-state">
            <ToolSupport size={64} aria-hidden="true" />
            <h2>Модуль ещё не включён на сервере</h2>
            <p>Нужна миграция схемы базы — при выпуске она применяется отдельным шагом. После неё обращения и исполнители по категориям станут доступны.</p>
          </div>
        ) : (
          <>
            <div className="nsp-bar">
              <nav className="nx-segment" aria-label="Статус обращения">
                {FILTERS.map((filter) => (
                  <button
                    key={filter.id || 'all'}
                    type="button"
                    aria-pressed={status === filter.id}
                    onClick={() => filterBy('status', filter.id)}
                  >
                    {filter.label}
                    {data && <span className="nsp-count">{data.counts[filter.id || 'all']}</span>}
                  </button>
                ))}
              </nav>
              <SearchField value={q} onChange={onSearch} placeholder="Номер, проблема, турист, сотрудник" label="Поиск по обращениям" />
              <Select
                label="Категория"
                value={category}
                onChange={(value) => filterBy('category', value)}
                groups={[{
                  options: [
                    { value: '', label: 'Все категории' },
                    ...meta.categories.map((c) => ({ value: c.id, label: c.label })),
                  ],
                }]}
              />
              <Select
                label="Приоритет"
                value={priority}
                onChange={(value) => filterBy('priority', value)}
                groups={[{
                  options: [
                    { value: '', label: 'Любой приоритет' },
                    ...meta.priorities.map((p) => ({ value: p.id, label: p.label })),
                  ],
                }]}
              />
              <Select
                label="Область"
                value={scope}
                onChange={(value) => filterBy('scope', value)}
                groups={[{ options: SCOPES.map((s) => ({ value: s.value, label: s.label })) }]}
              />
            </div>

            <div className="nsp-workspace" data-open={selectedId ? '' : undefined}>
              <section className="nsp-list" aria-label="Список обращений" aria-busy={loading}>
                {listError ? (
                  <div className="nx-state" data-tone="danger" role="alert">
                    <AlertCircle size={24} aria-hidden="true" />
                    <p>{listError}</p>
                    <button type="button" className="nx-ghost" onClick={refresh}>Повторить</button>
                  </div>
                ) : !data && loading ? (
                  <div className="nx-state"><Spinner size={22} label="Загружаю обращения" /></div>
                ) : data && data.tickets.length === 0 ? (
                  <div className="nx-state">
                    <ToolSupport size={64} aria-hidden="true" />
                    <p>{q || status || category || priority || scope ? 'По этим фильтрам обращений нет.' : 'Обращений пока нет — создайте первое, когда турист позвонит.'}</p>
                    {!q && !status && !category && !priority && !scope && (
                      <button type="button" className="nx-primary" onClick={() => setCreateOpen(true)}>
                        <Plus size={16} aria-hidden="true" /> Новое обращение
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="nsp-rows">
                    {data?.tickets.map((ticket) => (
                      <button
                        key={ticket.id}
                        type="button"
                        className="nsp-row"
                        aria-pressed={selectedId === String(ticket.id)}
                        onClick={() => setParams((previous) => { previous.set('ticket', String(ticket.id)); return previous; })}
                      >
                        <span className="nsp-row-top">
                          <span className="nsp-row-id">#{ticket.id}</span>
                          <span className="nsp-row-tags">
                            <span className="nx-tag" data-tone={statusTone(ticket.status)}>{ticket.statusLabel}</span>
                            <span className="nx-tag" data-tone={priorityTone(ticket.priority)}>{ticket.priorityLabel}</span>
                          </span>
                        </span>
                        <strong className="nsp-row-title">{ticket.problem}</strong>
                        <span className="nsp-row-meta">
                          {ticket.categoryLabel}{ticket.touristName ? ` · ${ticket.touristName}` : ''}
                        </span>
                        <span className="nsp-row-foot">
                          <span><span className="nsp-row-label">Менеджер:</span> {ticket.managerName || '—'}</span>
                          <span><span className="nsp-row-label">Исполнитель:</span> {ticket.assigneeName || 'не назначен'}</span>
                          <time dateTime={ticket.createdAt}>{formatTicketDate(ticket.createdAt)}</time>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </section>

              <section className="nsp-detail" aria-label="Карточка обращения" aria-busy={busy || Boolean(selectedId && !data && loading)}>
                {!selectedId ? (
                  <div className="nx-state">
                    <p>Выберите обращение, чтобы увидеть детали, или создайте новое.</p>
                  </div>
                ) : !current ? (
                  loading || !data ? <Spinner size={22} label="Загружаю обращение" /> : (
                    <div className="nx-state">
                      <p>Обращение не найдено в текущем списке.</p>
                      <button type="button" className="nx-ghost" onClick={() => { clearSelection(); refresh(); }}>К списку</button>
                    </div>
                  )
                ) : (
                  <>
                    <button type="button" className="nx-ghost nsp-detail-back" onClick={clearSelection}>
                      <ChevronLeft size={16} aria-hidden="true" /> К списку
                    </button>
                    <header className="nsp-detail-head">
                      <p className="nsp-meta">Обращение #{current.id} · {formatTicketDate(current.createdAt)} МСК</p>
                      <h2>{current.problem}</h2>
                      <div className="nsp-tags">
                        <span className="nx-tag" data-tone={statusTone(current.status)}>{current.statusLabel}</span>
                        <span className="nx-tag" data-tone={priorityTone(current.priority)}>{current.priorityLabel}</span>
                        <span className="nx-tag">{current.categoryLabel}</span>
                      </div>
                    </header>

                    <div className="nsp-fields">
                      <div className="nx-label">
                        Статус
                        <Select
                          label="Статус обращения"
                          value={current.status}
                          disabled={busy}
                          preferBelow
                          onChange={(value) => update(current, { status: value as SupportStatus })}
                          groups={[{ options: meta.statuses.map((s) => ({ value: s.id, label: s.label })) }]}
                        />
                      </div>
                      <div className="nx-label">
                        Приоритет
                        <Select
                          label="Приоритет обращения"
                          value={current.priority}
                          disabled={busy}
                          preferBelow
                          onChange={(value) => update(current, { priority: value as SupportPriority })}
                          groups={[{ options: meta.priorities.map((p) => ({ value: p.id, label: p.label })) }]}
                        />
                      </div>
                      <div className="nx-label">
                        Категория
                        <Select
                          label="Категория обращения"
                          value={current.category}
                          disabled={busy}
                          preferBelow
                          onChange={(value) => update(current, { category: value as SupportCategoryId })}
                          groups={[{ options: meta.categories.map((c) => ({ value: c.id, label: c.label })) }]}
                        />
                      </div>
                    </div>
                    <p className="nsp-hint">
                      Исполнитель привязан к категории: <b>{current.assigneeName || 'не назначен'}</b>. Смена категории сразу переназначает исполнителя.
                    </p>

                    {current.description
                      ? <p className="nsp-description">{current.description}</p>
                      : <p className="nsp-muted">Описание не заполнено.</p>}

                    <dl className="nsp-info">
                      <div><dt>Турист</dt><dd>{current.touristName || '—'}</dd></div>
                      <div><dt>Контакт</dt><dd>{current.touristContact || '—'}</dd></div>
                      <div><dt>Менеджер · создатель</dt><dd>{current.managerName || '—'}</dd></div>
                      <div><dt>Исполнитель</dt><dd>{current.assigneeName || 'Не назначен'}</dd></div>
                      <div><dt>Создано</dt><dd>{formatTicketDate(current.createdAt)}</dd></div>
                      {current.resolvedAt && <div><dt>Решено</dt><dd>{formatTicketDate(current.resolvedAt)}</dd></div>}
                    </dl>

                    <div className="nsp-actions">
                      {current.status === 'new' && (
                        <button type="button" className="nx-primary" disabled={busy} onClick={() => update(current, { status: 'in_progress' })}>
                          <Hand size={14} aria-hidden="true" /> Взять в работу
                        </button>
                      )}
                      {current.status === 'in_progress' && (
                        <>
                          <button type="button" className="nx-primary" disabled={busy} onClick={() => update(current, { status: 'resolved' })}>
                            <Check size={14} aria-hidden="true" /> Решено
                          </button>
                          <button type="button" className="nx-ghost" disabled={busy} onClick={() => update(current, { status: 'closed' })}>
                            <Archive size={14} aria-hidden="true" /> Закрыть
                          </button>
                        </>
                      )}
                      {current.status === 'resolved' && (
                        <>
                          <button type="button" className="nx-primary" disabled={busy} onClick={() => update(current, { status: 'closed' })}>
                            <Archive size={14} aria-hidden="true" /> Закрыть
                          </button>
                          <button type="button" className="nx-ghost" disabled={busy} onClick={() => update(current, { status: 'in_progress' })}>
                            <RotateCcw size={14} aria-hidden="true" /> Вернуть в работу
                          </button>
                        </>
                      )}
                      {current.status === 'closed' && (
                        <button type="button" className="nx-ghost" disabled={busy} onClick={() => update(current, { status: 'in_progress' })}>
                          <RotateCcw size={14} aria-hidden="true" /> Вернуть в работу
                        </button>
                      )}
                    </div>
                  </>
                )}
              </section>
            </div>
          </>
        )}
      </div>

      {createOpen && meta?.ready && (
        <CreateTicketSheet meta={meta} onClose={() => setCreateOpen(false)} onCreated={handleCreated} />
      )}
      {assigneesOpen && meta?.ready && (
        <AssigneesSheet meta={meta} onClose={() => setAssigneesOpen(false)} onSaved={handleAssigneesSaved} />
      )}
    </div>
  );
}
