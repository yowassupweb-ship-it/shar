import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  AlertCircle, Archive, Check, ChevronLeft, Plus, RotateCcw, SlidersHorizontal,
} from 'lucide-react';
import { paths } from '@/shared/navigation/routes';
import { realtime } from '@/shared/realtime/realtime';
import { ToolSupport } from '@/shared/ui/ToolGlyphs';
import { SearchField } from '@/shared/ui/SearchField';
import { Select } from '@/shared/ui/Select';
import { Spinner } from '@/shared/ui/Spinner';
import { showToast } from '@/shared/ui/Toast';
import {
  formatTicketDate, getSupportTicket, listSupportTickets, loadSupportMeta, sendSupportMessage, updateSupportTicket,
  type SupportList, type SupportMessage, type SupportMeta, type SupportPriority, type SupportScope,
  type SupportStatus, type SupportTicket, type SupportTicketChange,
} from './api';
import CreateTicketSheet from './CreateTicketSheet';
import AssigneesSheet from './AssigneesSheet';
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

function messageRole(ticket: SupportTicket, authorId: string): { label: string; role: 'specialist' | 'manager' | 'other' } {
  const manager = authorId === ticket.managerId;
  const specialist = Boolean(ticket.assigneeId) && authorId === ticket.assigneeId;
  if (manager && specialist) return { label: 'Менеджер и специалист', role: 'specialist' };
  if (specialist) return { label: 'Технический специалист', role: 'specialist' };
  if (manager) return { label: 'Менеджер', role: 'manager' };
  return { label: 'Участник', role: 'other' };
}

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
  const [messages, setMessages] = useState<SupportMessage[]>([]);
  const [messagesTicketId, setMessagesTicketId] = useState<string | null>(null);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState('');
  const [reply, setReply] = useState('');
  const [sending, setSending] = useState(false);
  const loadedTicket = useRef<string | null>(null);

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

  // Черновик ответа и ошибка переписки относятся к выбранному обращению — сбрасываем только при смене обращения.
  useEffect(() => {
    setReply('');
    setMessagesError('');
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId || !/^\d+$/.test(selectedId) || !meta?.ready) {
      loadedTicket.current = null;
      setMessages([]);
      setMessagesTicketId(null);
      setMessagesLoading(false);
      setMessagesError('');
      return undefined;
    }
    const controller = new AbortController();
    const switching = loadedTicket.current !== selectedId;
    loadedTicket.current = selectedId;
    setMessagesTicketId(selectedId);
    if (switching) {
      setMessages([]);
      setMessagesLoading(true);
      setMessagesError('');
    }
    getSupportTicket(Number(selectedId), controller.signal)
      .then(({ messages: list }) => { if (!controller.signal.aborted) setMessages(list); })
      .catch((e: Error) => { if (!controller.signal.aborted) setMessagesError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setMessagesLoading(false); });
    return () => controller.abort();
  }, [selectedId, meta?.ready, revision]);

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

  function sendReply(e?: FormEvent) {
    e?.preventDefault();
    if (!current || sending) return;
    const text = reply.trim();
    if (!text) return;
    setSending(true);
    setMessagesError('');
    sendSupportMessage(current.id, text)
      .then(({ message }) => {
        setMessagesTicketId(String(current.id));
        setMessages((prev) => (prev.some((m) => m.id === message.id) ? prev : [...prev, message]));
        setReply('');
        setRevision((n) => n + 1);
      })
      .catch((err: Error) => setMessagesError(err.message))
      .finally(() => setSending(false));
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
              {meta?.canManage && (
                <button type="button" className="nx-ghost" title="Категории и исполнители" onClick={() => setAssigneesOpen(true)}>
                  <SlidersHorizontal size={15} aria-hidden="true" /> Категории
                </button>
              )}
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
                          <span><span className="nsp-row-label">Создал:</span> {ticket.managerName || '—'}</span>
                          <span><span className="nsp-row-label">Передано:</span> {ticket.assigneeName || 'не назначено'}</span>
                          <time dateTime={ticket.createdAt}>{formatTicketDate(ticket.createdAt)}</time>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </section>

              <section className="nsp-detail" aria-label="Карточка обращения" aria-busy={busy || sending || Boolean(selectedId && !data && loading)}>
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
                ) : (() => {
                  const thread = messagesTicketId === String(current.id) ? messages : [];
                  const legacyMessage: SupportMessage | null = (!messagesLoading && messagesTicketId === String(current.id)
                    && thread.length === 0 && current.description)
                    ? {
                      id: 0, ticketId: current.id, authorId: current.managerId,
                      authorName: current.managerName || 'Менеджер', text: current.description, createdAt: current.createdAt,
                    }
                    : null;
                  const shown = thread.length ? thread : legacyMessage ? [legacyMessage] : [];
                  const meId = meta.me.id;
                  const isAssignee = current.assigneeId === meId;
                  const isManager = current.managerId === meId;
                  const replyPlaceholder = isAssignee && !isManager
                    ? 'Ответ менеджеру: уточнение или решение проблемы'
                    : isManager && !isAssignee
                      ? 'Сообщение специалисту: что уточнить у туриста'
                      : 'Сообщение по обращению';
                  return (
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
                        {meta.canManage && (
                          <>
                            <div className="nx-label">
                              Категория
                              <Select
                                label="Категория обращения"
                                value={current.category}
                                disabled={busy}
                                preferBelow
                                searchLabel="Поиск категории"
                                onChange={(value) => update(current, { category: value })}
                                groups={[{ options: meta.categories.map((c) => ({ value: c.id, label: c.label })) }]}
                              />
                            </div>
                            <div className="nx-label">
                              Передано
                              <Select
                                label="Кому передано обращение"
                                value={current.assigneeId || ''}
                                disabled={busy}
                                preferBelow
                                searchLabel="Поиск сотрудника"
                                onChange={(value) => update(current, { assigneeId: value || null })}
                                groups={[{
                                  options: [
                                    { value: '', label: 'Не назначен' },
                                    ...(current.assigneeId && !meta.users.some((u) => u.id === current.assigneeId)
                                      ? [{ value: current.assigneeId, label: current.assigneeName || 'Недоступный сотрудник' }]
                                      : []),
                                    ...meta.users.map((u) => ({ value: u.id, label: u.position ? `${u.name} · ${u.position}` : u.name })),
                                  ],
                                }]}
                              />
                            </div>
                          </>
                        )}
                      </div>
                      <p className="nsp-hint">
                        {meta.canManage
                          ? <>Исполнитель привязан к категории: <b>{current.assigneeName || 'не назначен'}</b>. Смена категории переназначает исполнителя; передачу можно изменить вручную.</>
                          : <>Передано: <b>{current.assigneeName || 'не назначено'}</b>. Категорию и исполнителя меняет администратор.</>}
                      </p>

                      <dl className="nsp-info">
                        <div><dt>Турист</dt><dd>{current.touristName || '—'}</dd></div>
                        <div><dt>Контакт</dt><dd>{current.touristContact || '—'}</dd></div>
                        <div><dt>Создал</dt><dd>{current.managerName || '—'}</dd></div>
                        <div><dt>Передано</dt><dd>{current.assigneeName || 'Не назначено'}</dd></div>
                        <div><dt>Категория</dt><dd>{current.categoryLabel}</dd></div>
                        <div><dt>Создано</dt><dd>{formatTicketDate(current.createdAt)}</dd></div>
                        {current.resolvedAt && <div><dt>Решено</dt><dd>{formatTicketDate(current.resolvedAt)}</dd></div>}
                      </dl>

                      <div className="nsp-actions">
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

                      <section className="nsp-thread-wrap" aria-label="Переписка по обращению">
                        <h3 className="nsp-thread-title">Переписка</h3>
                        {messagesLoading && messagesTicketId === String(current.id) ? (
                          <div className="nsp-thread-loading"><Spinner size={18} label="Загружаю переписку" /></div>
                        ) : shown.length === 0 ? (
                          <p className="nsp-muted">Сообщений пока нет — напишите специалисту или менеджеру.</p>
                        ) : (
                          <div className="nsp-thread">
                            {shown.map((msg) => {
                              const role = messageRole(current, msg.authorId);
                              return (
                                <article key={msg.id || 'legacy'} className="nsp-msg" data-role={role.role}>
                                  <header className="nsp-msg-head">
                                    <span className="nsp-msg-author">{msg.authorName || 'Участник'}</span>
                                    <span className="nx-tag" data-tone={role.role === 'specialist' ? 'accent' : undefined}>{role.label}</span>
                                    <time dateTime={msg.createdAt}>{formatTicketDate(msg.createdAt)}</time>
                                  </header>
                                  <p className="nsp-msg-text">{msg.text}</p>
                                </article>
                              );
                            })}
                          </div>
                        )}
                        <form className="nsp-reply" onSubmit={sendReply}>
                          <textarea
                            rows={2}
                            value={reply}
                            maxLength={4000}
                            placeholder={replyPlaceholder}
                            aria-label="Сообщение по обращению"
                            disabled={sending}
                            onChange={(e) => setReply(e.target.value)}
                          />
                          <div className="nsp-reply-actions">
                            <span className="nsp-hint">Уведомление уйдёт второй стороне обращения.</span>
                            <button type="submit" className="nx-primary" disabled={sending || !reply.trim()}>
                              {sending ? 'Отправляем…' : 'Отправить'}
                            </button>
                          </div>
                        </form>
                        {messagesError && <p className="nx-error" role="alert">{messagesError}</p>}
                      </section>
                    </>
                  );
                })()}
              </section>
            </div>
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
