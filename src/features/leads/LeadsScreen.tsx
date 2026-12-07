import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { AlertCircle, ArrowUpRight, Check, ChevronLeft, ChevronRight, Hand, Mail, MessageSquare, Phone, RotateCcw } from 'lucide-react';
import { LeadManagementToolIcon, LeadsToolIcon } from '@/shared/ui/CoreIcon';
import { useChatStore } from '@/features/chat';
import { links, paths } from '@/shared/navigation/routes';
import { realtime } from '@/shared/realtime/realtime';
import { SearchField } from '@/shared/ui/SearchField';
import { Select } from '@/shared/ui/Select';
import { Spinner } from '@/shared/ui/Spinner';
import { showToast } from '@/shared/ui/Toast';
import { MailLink } from '@/features/mail';
import {
  canActOnLead, changeLead, formatLeadDate, getLead, LEADS_PAGE_SIZE, listLeads, loadLeadSettings, STATUS_LABEL,
  type Lead, type LeadChange, type LeadManagement, type LeadScope, type LeadSettings, type LeadStatus,
} from './api';
import { LeadCalendarTab } from './LeadCalendarTab';
import { LeadPersonSelect } from './LeadPersonSelect';
import './leads.css';

const FILTERS: { id: LeadStatus | ''; label: string }[] = [
  { id: '', label: 'Все' }, { id: 'new', label: 'Новые' }, { id: 'work', label: 'В работе' }, { id: 'done', label: 'Закрытые' },
];
const SCOPES = [
  { value: '', label: 'Все обращения' }, { value: 'mine', label: 'Мои и по дежурству' },
  { value: 'unassigned', label: 'Без ответственного' }, { value: 'repeat', label: 'Повторные' },
];

const FIELD_LABEL: [keyof Lead['fields'], string][] = [
  ['where', 'Куда'], ['date', 'Желаемая дата'], ['count', 'Размер группы'], ['question', 'Вопрос'], ['contact', 'Как связаться'],
  ['organization', 'Организация'], ['tour', 'Тур (из отзыва)'], ['text', 'Отзыв'], ['comment', 'Комментарий'],
];

const nameOf = (lead: Lead) => lead.fields.name || lead.fields.contact || lead.fields.phone || lead.fields.email || lead.kindLabel;

export default function LeadsScreen() {
  const me = useChatStore((s) => s.me);
  const [params, setParams] = useSearchParams();
  const selected = params.get('lead');
  const status = FILTERS.find((filter) => filter.id === params.get('status'))?.id || '';
  const scope = (params.get('scope') || '') as LeadScope;
  const site = params.get('site') || '';
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const [data, setData] = useState<Awaited<ReturnType<typeof listLeads>> | null>(null);
  const [settings, setSettings] = useState<LeadSettings | LeadManagement | null>(null);
  const [detail, setDetail] = useState<Lead | null>(null);
  const [listError, setListError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  // В карточке заявки две вкладки: само обращение и календарь назначений (только просмотр).
  const [tab, setTab] = useState<'lead' | 'calendar'>('lead');
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const previousDetail = useRef<string | null>(null);

  const refresh = () => setRevision((n) => n + 1);

  useEffect(() => realtime.subscribe((event) => {
    if ((event as { type?: string }).type === 'leads_changed') setRevision((n) => n + 1);
  }), []);

  useEffect(() => {
    const controller = new AbortController();
    loadLeadSettings(controller.signal).then(setSettings).catch(() => {});
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      setListError('');
      listLeads({ status, site, q, scope, offset: page * LEADS_PAGE_SIZE }, controller.signal)
        .then(setData).catch((e: Error) => { if (!controller.signal.aborted) setListError(e.message); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, q ? 200 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [status, site, q, scope, page, revision]);

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    getLead(selected, controller.signal).then(({ lead }) => { setDetail(lead); setDetailError(''); })
      .catch((e: Error) => { if (!controller.signal.aborted) setDetailError(e.message); });
    return () => controller.abort();
  }, [selected, revision]);

  const current = detail?.id === selected ? detail : null;
  useEffect(() => {
    if (!current && !selected) previousDetail.current = null;
    if (current && previousDetail.current !== current.id) {
      previousDetail.current = current.id;
      setTab('lead');
      detailHeading.current?.focus();
    }
  }, [current, selected]);

  function update(lead: Lead, change: LeadChange) {
    setBusy(true);
    changeLead(lead.id, change).then(({ lead: updated }) => setDetail(updated))
      .catch((e: Error) => showToast(e.message, 'error'))
      .finally(() => { setBusy(false); refresh(); });
  }

  function closeDetail() {
    setParams((previous) => { previous.delete('lead'); return previous; });
    requestAnimationFrame(() => document.getElementById(`lead-row-${selected}`)?.focus());
  }

  function filterBy(key: 'site' | 'scope' | 'status', value: string) {
    setParams((previous) => {
      if (value) previous.set(key, value); else previous.delete(key);
      return previous;
    }, { replace: true });
    setPage(0);
  }

  const management = settings && 'managers' in settings ? settings : null;
  const canManage = settings?.canManage || me?.role === 'admin';

  return (
    <div className="nx-page nx-scroll-y">
      <div className="nx-page-inner" data-wide="">
        <header className="nx-page-head">
          <Link className="nx-icon-btn nx-page-back" aria-label="Назад в «Ещё»" to={paths.more}><ChevronLeft size={20} /></Link>
          <h1>Заявки</h1>
          {canManage && <Link className="nx-ghost nx-page-tools" to={paths.leadManagement}><LeadManagementToolIcon size={20} /> Управление заявками</Link>}
        </header>
        <div className="nld-bar">
          <nav className="nx-segment" aria-label="Статус">
            {FILTERS.map((filter) => (
              <button key={filter.id || 'all'} type="button" aria-pressed={status === filter.id}
                onClick={() => filterBy('status', filter.id)}>
                {filter.label}{filter.id && data && <span className="nld-count">{data.counts[filter.id]}</span>}
              </button>
            ))}
          </nav>
          <SearchField value={q} onChange={(value) => { setQ(value); setPage(0); }} placeholder="Имя, телефон, тур" label="Поиск по заявкам" />
          <Select label="Источник" value={site} onChange={(value) => filterBy('site', value)} groups={[{ options: [
            { value: '', label: 'Все источники' },
            ...Object.entries(settings?.sources || {}).map(([value, source]) => ({ value, label: source.url.replace(/^https:\/\//, '') || source.label })),
          ] }]} />
          <Select label="Распределение" value={scope} onChange={(value) => filterBy('scope', value)} groups={[{ options: SCOPES }]} />
        </div>
        <div className="nld-workspace" data-open={selected ? '' : undefined}>
          <section className="nld-inbox" aria-label="Список заявок" aria-busy={loading}>
            {listError ? (
              <div className="nx-state" data-tone="danger" role="alert"><AlertCircle size={24} aria-hidden="true" /><p>{listError}</p><button className="nx-ghost" onClick={refresh}>Повторить</button></div>
            ) : !data ? (
              <div className="nx-state"><Spinner size={22} label="Загружаю заявки" /></div>
            ) : data.leads.length === 0 ? (
              <div className="nx-state"><LeadsToolIcon size={64} aria-hidden="true" /><p>{q || site || scope ? 'По этим фильтрам заявок нет.' : 'Заявок в этом списке пока нет.'}</p></div>
            ) : (
              <div className="nld-list">
                {data.leads.map((lead) => (
                  <button key={lead.id} id={`lead-row-${lead.id}`} type="button" className="nld-list-row" aria-pressed={selected === lead.id}
                    onClick={() => { setDetailError(''); setDetail(lead); setParams((current) => { current.set('lead', lead.id); return current; }); }}>
                    <span className="nld-list-main"><strong>{nameOf(lead)}</strong><span>{lead.kindLabel} · {lead.siteLabel}</span>
                      {lead.previousLeadId && <span className="nld-repeat">{lead.dutyId === me?.id ? 'Повторное · Ваше дежурство' : 'Повторное обращение'}</span>}
                    </span>
                    <span className="nld-side">
                      <time dateTime={lead.createdAt}>{formatLeadDate(lead.createdAt)}</time>
                      <span className="cxl-lead-status" data-status={lead.status}>{STATUS_LABEL[lead.status]}</span>
                      <span>{lead.assigneeName || 'Без ответственного'}</span>
                    </span>
                  </button>
                ))}
              </div>
            )}
            {(page > 0 || data?.hasMore) && (
              <nav className="nld-pages" aria-label="Страницы заявок">
                <button type="button" className="nx-ghost" disabled={!page || loading} onClick={() => setPage(page - 1)}><ChevronLeft size={16} aria-hidden="true" /> Назад</button>
                <span>Страница {page + 1}</span>
                <button type="button" className="nx-ghost" disabled={!data?.hasMore || loading} onClick={() => setPage(page + 1)}>Дальше <ChevronRight size={16} aria-hidden="true" /></button>
              </nav>
            )}
          </section>
          <section className="nld-detail" aria-label="Карточка заявки" aria-busy={Boolean(selected && !current && !detailError) || busy}>
            {!selected ? <div className="nx-state"><p>Выберите заявку, чтобы увидеть обращение и контакты.</p></div> : (
              <>
                <button type="button" className="nx-ghost nld-detail-back" onClick={closeDetail}><ChevronLeft size={16} aria-hidden="true" /> К списку</button>
                {detailError ? <p role="alert">{detailError} <button className="nx-ghost" onClick={refresh}>Повторить</button></p> :
                  !current ? <Spinner size={22} label="Загружаю заявку" /> : (
                    <>
                      <header className="nld-detail-head">
                        <p className="nld-meta">{current.kindLabel} · {current.siteLabel} · {formatLeadDate(current.createdAt)} МСК</p>
                        <h2 ref={detailHeading} tabIndex={-1}>{nameOf(current)}</h2>
                        <span className="cxl-lead-status" data-status={current.status}>{STATUS_LABEL[current.status]}</span>
                      </header>
                      <nav className="nx-segment nld-detail-tabs" role="group" aria-label="Разделы заявки">
                        <button type="button" aria-pressed={tab === 'lead'} onClick={() => setTab('lead')}>Обращение</button>
                        <button type="button" aria-pressed={tab === 'calendar'} onClick={() => setTab('calendar')}>Календарь</button>
                      </nav>
                      {tab === 'calendar' ? <LeadCalendarTab lead={current} sites={settings?.sources || {}} /> : (
                        <>
                          <LeadDetails lead={current} base={settings?.sources[current.site]?.url} />
                          {current.previousLeadId && <Link className="nld-chatlink" to={links.lead(current.previousLeadId)}>Заявка клиента за прошлую неделю <ChevronRight size={14} aria-hidden="true" /></Link>}
                          {management ? (
                            <div className="nx-label">Ответственный
                              <LeadPersonSelect label="Ответственный" disabled={busy} value={current.assigneeId || ''} people={management.managers}
                                emptyLabel="Без ответственного" unavailable={current.assigneeName || 'Недоступный сотрудник'}
                                onChange={(value) => update(current, { assigneeId: value || null })} />
                            </div>
                          ) : <p className="nld-meta">{current.assigneeName ? `Ответственный · ${current.assigneeName}` : 'Без ответственного'}</p>}
                          <div className="cxl-lead-foot">
                            {current.chatId && current.messageId && <Link className="nld-chatlink" to={links.chat(current.chatId)}><MessageSquare size={14} aria-hidden="true" /> Обсуждение</Link>}
                            {canActOnLead(current, me?.id, canManage) && (current.status === 'new' ?
                              <button className="nx-primary" disabled={busy} onClick={() => update(current, { take: true })}><Hand size={14} aria-hidden="true" /> Взять в работу</button> :
                              current.status === 'work' ?
                                <button className="nx-primary" disabled={busy} onClick={() => update(current, { status: 'done' })}><Check size={14} aria-hidden="true" /> Закрыть заявку</button> :
                                <button className="nx-ghost" disabled={busy} onClick={() => update(current, { status: 'work' })}><RotateCcw size={14} aria-hidden="true" /> Вернуть в работу</button>)}
                          </div>
                        </>
                      )}
                    </>
                  )}
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

function LeadDetails({ lead, base }: { lead: Lead; base?: string }) {
  const { phone, email } = lead.fields;
  return (
    <>
      {(phone || email) && <div className="cxl-lead-contacts">
        {phone && <a href={`tel:${phone.replace(/[^\d+]/g, '')}`}><Phone size={14} aria-hidden="true" />{phone}</a>}
        {email && <MailLink email={email}><Mail size={14} aria-hidden="true" />{email}</MailLink>}
      </div>}
      <dl className="cxl-lead-rows">
        {FIELD_LABEL.filter(([key]) => lead.fields[key]).map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{lead.fields[key]}</dd></div>)}
        {lead.tours && <div><dt>Туры из избранного</dt><dd>{lead.tours}</dd></div>}
      </dl>
      {base && <div className="cxl-lead-links">
        {lead.tour && <a href={`${base}/tour/${encodeURIComponent(lead.tour.id)}`} target="_blank" rel="noopener noreferrer">{lead.tour.title} (№ {lead.tour.id})<ArrowUpRight size={14} aria-hidden="true" /></a>}
        {lead.page?.startsWith('/') && <a href={base + lead.page} target="_blank" rel="noopener noreferrer">{lead.pageName || 'Страница заявки'}<ArrowUpRight size={14} aria-hidden="true" /></a>}
      </div>}
    </>
  );
}
