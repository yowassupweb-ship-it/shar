import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  AlertCircle, ChevronLeft, ListFilter, Plus, SlidersHorizontal, UserRound,
} from 'lucide-react';
import { useLayoutMode } from '@/shared/layout/policy';
import { paths } from '@/shared/navigation/routes';
import { realtime } from '@/shared/realtime/realtime';
import { ToolSupport } from '@/shared/ui/ToolGlyphs';
import { SearchField } from '@/shared/ui/SearchField';
import { Select } from '@/shared/ui/Select';
import Splitter from '@/shared/ui/Splitter';
import { Spinner } from '@/shared/ui/Spinner';
import { showToast } from '@/shared/ui/Toast';
import {
  formatTicketDate, getSupportTicket, listSupportTickets, loadSupportMeta, updateSupportTicket,
  type SupportList, type SupportMeta, type SupportPriority, type SupportScope,
  type SupportStatus, type SupportTicket, type SupportTicketChange,
} from './api';
import CreateTicketSheet from './CreateTicketSheet';
import AssigneesSheet from './AssigneesSheet';
import TicketView from './TicketView';
import './support.css';

const FILTERS: { id: SupportStatus | ''; label: string }[] = [
  { id: '', label: 'Все' },
  { id: 'in_progress', label: 'В работе' },
  { id: 'resolved', label: 'Решено' },
  { id: 'closed', label: 'Закрыты' },
];
const SCOPES: { value: SupportScope; label: string }[] = [
  { value: '', label: 'Все обращения' },
  { value: 'mine', label: 'Мои обращения' },
  { value: 'unassigned', label: 'Не передано' },
];

const statusTone = (status: SupportStatus) =>
  status === 'in_progress' ? 'warn' : status === 'resolved' ? 'ok' : undefined;
const priorityTone = (priority: SupportPriority) =>
  priority === 'urgent' ? 'danger' : priority === 'high' ? 'warn' : undefined;

export default function SupportScreen() {
  const layout = useLayoutMode();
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
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [extraTicket, setExtraTicket] = useState<SupportTicket | null>(null);
  const [extraLoading, setExtraLoading] = useState(false);
  const workspace = useRef<HTMLDivElement>(null);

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
  const normalizedRawStatus = rawStatus === 'new' ? 'in_progress' : rawStatus;
  const status = (FILTERS.some((f) => f.id === normalizedRawStatus) ? normalizedRawStatus : '') as SupportStatus | '';
  const rawScope = params.get('scope') || '';
  const scope = (SCOPES.some((s) => s.value === rawScope) ? rawScope : '') as SupportScope;
  const rawCategory = params.get('category') || '';
  const category = meta?.categories.some((c) => c.id === rawCategory) ? rawCategory : '';
  const rawPriority = params.get('priority') || '';
  const priority = (meta?.priorities.some((p) => p.id === rawPriority) ? rawPriority : '') as SupportPriority | '';

  useEffect(() => {
    if (!meta?.ready) {
      setData(null);
      setLoading(false);
      return undefined;
    }
    const controller = new AbortController();
    setLoading(true);
    setListError('');
    listSupportTickets({ all: true }, controller.signal)
      .then(setData)
      .catch((e: Error) => { if (!controller.signal.aborted) setListError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [meta?.ready, revision]);

  // Обращение из архива (или открытое по ссылке из уведомления) может не быть
  // в текущем списке «Все» — догружаем его карточку отдельно.
  useEffect(() => {
    if (!selectedId || !meta?.ready) {
      setExtraTicket(null);
      setExtraLoading(false);
      return undefined;
    }
    if (!data || loading) return undefined;
    if (data.tickets.some((ticket) => String(ticket.id) === selectedId)) {
      setExtraTicket(null);
      setExtraLoading(false);
      return undefined;
    }
    if (extraTicket && String(extraTicket.id) === selectedId) return undefined;
    const controller = new AbortController();
    setExtraLoading(true);
    getSupportTicket(Number(selectedId), controller.signal)
      .then((detail) => {
        if (controller.signal.aborted) return;
        setExtraTicket(detail.ticket);
        setExtraLoading(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setExtraTicket(null);
        setExtraLoading(false);
      });
    return () => controller.abort();
  }, [selectedId, meta?.ready, data, loading, extraTicket]);

  const current = selectedId
    ? data?.tickets.find((ticket) => String(ticket.id) === selectedId)
      || (extraTicket && String(extraTicket.id) === selectedId ? extraTicket : null)
    : null;

  function matchesList(ticket: SupportTicket): boolean {
    if (status === '' || status === 'in_progress') {
      if (ticket.status !== 'in_progress') return false;
    } else if (ticket.status !== status) {
      return false;
    }
    if (category && ticket.category !== category) return false;
    if (priority && ticket.priority !== priority) return false;
    if (scope === 'unassigned' && ticket.assigneeId) return false;
    if (scope === 'mine' && meta && ticket.managerId !== meta.me.id && ticket.assigneeId !== meta.me.id) return false;
    const term = q.trim().toLowerCase();
    if (term) {
      const haystack = [
        ticket.id, ticket.problem, ticket.description, ticket.touristName, ticket.touristContact,
        ticket.categoryLabel, ticket.priorityLabel, ticket.statusLabel, ticket.managerName, ticket.assigneeName,
      ].join(' ').toLowerCase();
      if (!haystack.includes(term)) return false;
    }
    return true;
  }

  const visibleTickets = data ? data.tickets.filter(matchesList) : [];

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
        const stillListed = matchesList(updated);
        setData((existing) => {
          if (!existing) return existing;
          const tickets = stillListed
            ? existing.tickets.map((item) => (item.id === updated.id ? updated : item))
            : existing.tickets.filter((item) => item.id !== updated.id);
          return { ...existing, tickets };
        });
        if (extraTicket && extraTicket.id === updated.id) setExtraTicket(updated);
        if (!stillListed && selectedId === String(updated.id)) {
          clearSelection();
          if (updated.status === 'resolved' || updated.status === 'closed') {
            showToast(`Обращение #${updated.id} перемещено в архив`, 'success');
          }
        }
        setRevision((n) => n + 1);
      })
      .catch((e: Error) => showToast(e.message, 'error'))
      .finally(() => setBusy(false));
  }

  function handleCreated(ticket: SupportTicket) {
    setCreateOpen(false);
    setData((existing) => existing && { ...existing, tickets: [ticket, ...existing.tickets.filter((t) => t.id !== ticket.id)] });
    setQ('');
    setParams({ ticket: String(ticket.id) }, { replace: true });
    setRevision((n) => n + 1);
    showToast(`Обращение #${ticket.id} создано и в работе`, 'success');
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
          if (ticket.status === 'resolved' || ticket.status === 'closed') return ticket;
          const category = byCategory.get(ticket.category);
          if (!category) return ticket;
          return { ...ticket, assigneeId: category.assigneeId, assigneeName: category.assigneeName || '' };
        }),
      };
    });
    setAssigneesOpen(false);
    setRevision((n) => n + 1);
  }

  const filterCount = [category, priority, scope].filter(Boolean).length;
  const filtered = Boolean(q || status || filterCount);
  const hasArchived = Boolean(data && data.counts.resolved + data.counts.closed > 0);
  const ready = Boolean(meta?.ready);

  function resetFilters() {
    setQ('');
    setParams({}, { replace: true });
  }

  return (
    <div className="nx-page nsp-page" data-open={!metaError && ready && selectedId ? '' : undefined}>
      <header className="nx-page-head nsp-head">
        <Link className="nx-icon-btn nx-page-back" aria-label="Назад в «Ещё»" to={paths.more}><ChevronLeft size={20} /></Link>
        <h1>Техподдержка</h1>
        {ready && (
          <div className="nx-page-tools nsp-head-tools">
            {meta?.canManage && (
              <button type="button" className="nx-ghost" aria-label="Категории и исполнители" title="Категории и исполнители" onClick={() => setAssigneesOpen(true)}>
                <SlidersHorizontal size={15} aria-hidden="true" /> <span>Категории</span>
              </button>
            )}
            <button type="button" className="nx-primary" aria-label="Новое обращение" title="Новое обращение" onClick={() => setCreateOpen(true)}>
              <Plus size={16} aria-hidden="true" /> <span>Новое обращение</span>
            </button>
          </div>
        )}
      </header>

      <div className="nsp-workspace" ref={workspace}>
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
            <section className="nsp-inbox" aria-label="Список обращений" aria-busy={loading}>
              <div className="nsp-list-head">
                <div className="nsp-search">
                  <SearchField value={q} onChange={onSearch} placeholder="Поиск по обращениям" label="Поиск по номеру, проблеме, туристу или сотруднику" />
                  <button type="button" className="nx-ghost nsp-filter-btn" aria-expanded={filtersOpen}
                    aria-label={filterCount ? `Фильтры, выбрано: ${filterCount}` : 'Фильтры'} title="Фильтры"
                    onClick={() => setFiltersOpen(!filtersOpen)}>
                    <ListFilter size={17} aria-hidden="true" />
                    <span>Фильтры</span>
                    {filterCount > 0 && <b>{filterCount}</b>}
                  </button>
                </div>
                {filtersOpen && (
                  <div className="nsp-filters">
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
                    <button type="button" className="nx-ghost" onClick={resetFilters} disabled={!filtered}>Сбросить</button>
                  </div>
                )}
                <nav className="nx-segment" aria-label="Статус обращения">
                  {FILTERS.map((filter) => (
                    <button
                      key={filter.id || 'all'}
                      type="button"
                      aria-pressed={status === filter.id}
                      title={filter.id === '' ? 'Активные обращения; решённые и закрытые — в архиве' : undefined}
                      onClick={() => filterBy('status', filter.id)}
                    >
                      {filter.label}
                      {data && <span className="nsp-count">{data.counts[filter.id || 'all']}</span>}
                    </button>
                  ))}
                </nav>
              </div>

              <div className="nsp-queue nx-scroll-y">
                {listError ? (
                  <div className="nx-state" data-tone="danger" role="alert">
                    <AlertCircle size={24} aria-hidden="true" />
                    <p>{listError}</p>
                    <button type="button" className="nx-ghost" onClick={refresh}>Повторить</button>
                  </div>
                ) : !data && loading ? (
                  <div className="nx-state"><Spinner size={22} label="Загружаю обращения" /></div>
                ) : data && visibleTickets.length === 0 ? (
                  <div className="nx-state">
                    <ToolSupport size={64} aria-hidden="true" />
                    <p>{filtered
                      ? 'По этим фильтрам обращений нет.'
                      : hasArchived
                        ? 'Активных обращений нет — решённые и закрытые лежат в архиве.'
                        : 'Обращений пока нет — создайте первое, когда турист позвонит.'}</p>
                    {filtered ? (
                      <button type="button" className="nx-ghost" onClick={resetFilters}>Сбросить фильтры</button>
                    ) : (
                      <button type="button" className="nx-primary" onClick={() => setCreateOpen(true)}>
                        <Plus size={16} aria-hidden="true" /> Новое обращение
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="nsp-rows">
                    {visibleTickets.map((ticket) => (
                      <button
                        key={ticket.id}
                        type="button"
                        className="nsp-item"
                        aria-pressed={selectedId === String(ticket.id)}
                        onClick={() => setParams((previous) => { previous.set('ticket', String(ticket.id)); return previous; })}
                      >
                        <span className="nsp-row-top">
                          <span>#{ticket.id} · {ticket.categoryLabel}</span>
                          <time dateTime={ticket.createdAt}>{formatTicketDate(ticket.createdAt)}</time>
                        </span>
                        <strong className="nsp-row-title">{ticket.problem}</strong>
                        {ticket.touristName && <span className="nsp-row-tourist">{ticket.touristName}</span>}
                        <span className="nsp-row-foot">
                          <span className="nx-tag" data-tone={statusTone(ticket.status)}>{ticket.statusLabel}</span>
                          <span className="nx-tag" data-tone={priorityTone(ticket.priority)}>{ticket.priorityLabel}</span>
                          <span className="nsp-owner" title={`Создал: ${ticket.managerName || '—'} · Исполнитель: ${ticket.assigneeName || 'не назначен'}`}>
                            <UserRound size={14} aria-hidden="true" />
                            <span>{ticket.assigneeName || 'Не назначен'}</span>
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </section>
            {layout !== 'compact' && (
              // После расширения окна заново берём сохранённую ширину, а не предел узкого окна.
              <Splitter key={layout} containerRef={workspace} cssVar="--nsp-list" storageKey="nx:support-list-width"
                min={320} max={700} maxRatio={0.46} initial={440} label="Ширина списка обращений" />
            )}

            <section className="nsp-detail" aria-label="Карточка обращения" aria-busy={busy || Boolean(selectedId && loading)}>
              {!selectedId ? (
                <div className="nx-state">
                  <ToolSupport size={56} aria-hidden="true" />
                  <h2>Выберите обращение</h2>
                  <p>Здесь появятся переписка и данные туриста.</p>
                </div>
              ) : !current ? (
                <div className="nx-state">
                  {!listError && (loading || !data || extraLoading) ? <Spinner size={22} label="Загружаю обращение" /> : (
                    <>
                      <p>{listError || 'Обращение не найдено в текущем списке.'}</p>
                      <button type="button" className="nx-ghost" onClick={() => { clearSelection(); refresh(); }}>К списку</button>
                    </>
                  )}
                </div>
              ) : (
                <TicketView key={current.id} ticket={current} meta={meta} busy={busy} revision={revision}
                  onBack={clearSelection} onChange={(change) => update(current, change)} onSent={refresh} />
              )}
            </section>
          </>
        )}
      </div>

      {createOpen && meta?.ready && (
        <CreateTicketSheet meta={meta} onClose={() => setCreateOpen(false)} onCreated={handleCreated} />
      )}
      {assigneesOpen && meta?.ready && meta.canManage && (
        <AssigneesSheet
          meta={meta}
          onClose={() => setAssigneesOpen(false)}
          onSaved={handleAssigneesSaved}
          onMeta={setMeta}
        />
      )}
    </div>
  );
}
