import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, CircleDot, Globe2, Plus, Trash2 } from 'lucide-react';
import { chatTitle, isGroupChat, useChatStore } from '@/features/chat';
import { paths } from '@/shared/navigation/routes';
import { realtime } from '@/shared/realtime/realtime';
import { Avatar } from '@/shared/ui/Avatar';
import { Select } from '@/shared/ui/Select';
import { Spinner } from '@/shared/ui/Spinner';
import { showToast } from '@/shared/ui/Toast';
import { formatLeadDate, loadLeadSettings, saveLeadSettings, type DistributionMode, type LeadManagement, type LeadRules, type SourceRule } from './api';
import { LeadPersonSelect } from './LeadPersonSelect';
import './leads.css';

const MODES: { id: DistributionMode; label: string }[] = [
  { id: 'manual', label: 'Вручную' }, { id: 'queue', label: 'По очереди' }, { id: 'duty', label: 'По дежурству' },
];

const SECTIONS = ['Распределение', 'Источники'] as const;
const WEEKS_ON_PAGE = 5;
const EMPTY_RULE: SourceRule = { mode: 'manual', queue: [], duty: {} };

function domain(url: string) {
  try { return new URL(url).hostname; } catch { return ''; }
}

function dateAfter(start: string, days: number) {
  const date = new Date(`${start}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const weekLabel = (iso: string) => new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' })
  .formatRange(new Date(`${iso}T00:00:00Z`), new Date(`${dateAfter(iso, 6)}T00:00:00Z`));

export default function LeadManagementScreen() {
  const chats = useChatStore((s) => s.chats);
  const users = useChatStore((s) => s.users);
  const me = useChatStore((s) => s.me);
  const [original, setOriginal] = useState<LeadManagement | null>(null);
  const [live, setLive] = useState<LeadManagement | null>(null);
  const [draft, setDraft] = useState<LeadRules | null>(null);
  const [section, setSection] = useState<typeof SECTIONS[number]>('Распределение');
  const [weekOffset, setWeekOffset] = useState(0);
  const [employee, setEmployee] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [selectedSource, setSelectedSource] = useState('corp');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    loadLeadSettings(controller.signal).then((settings) => {
      if (!settings.canManage || !('managers' in settings)) throw new Error('У вашей учётной записи нет доступа к управлению заявками.');
      setOriginal(settings);
      setLive(settings);
      setDraft(settings);
      setError('');
    }).catch((e: Error) => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [reload]);

  useEffect(() => {
    let request: AbortController | undefined;
    const unsubscribe = realtime.subscribe((event) => {
      if ((event as { type?: string }).type !== 'leads_changed') return;
      request?.abort();
      request = new AbortController();
      loadLeadSettings(request.signal).then((settings) => { if ('managers' in settings) setLive(settings); }).catch(() => {});
    });
    return () => { unsubscribe(); request?.abort(); };
  }, []);

  const options = useMemo(() => Object.values(chats).filter(isGroupChat)
    .map((chat) => ({ id: chat.id, title: chatTitle(chat, me, users) }))
    .sort((a, b) => a.title.localeCompare(b.title, 'ru')), [chats, me, users]);

  const dirty = draft !== original;
  const patch = (change: Partial<LeadRules>) => setDraft((previous) => previous ? { ...previous, ...change } : previous);

  function save() {
    if (!draft || pending) return;
    const { routes, sources, revision } = draft;
    const rules = Object.fromEntries(Object.entries(draft.rules).filter(([id, rule]) => rule !== original?.rules[id]));
    setError('');
    setPending(true);
    saveLeadSettings({ rules, routes, sources, revision }).then((saved) => {
      setOriginal(saved);
      setLive(saved);
      setDraft(saved);
      showToast('Настройки заявок сохранены', 'success');
    }).catch((e: Error) => setError(e.message)).finally(() => setPending(false));
  }

  function move(queue: string[], index: number, step: number) {
    const changed = [...queue];
    [changed[index], changed[index + step]] = [changed[index + step], changed[index]];
    patchRule({ queue: changed });
  }

  function addSource() {
    if (!draft) return;
    const id = sourceId.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id) || Object.hasOwn(draft.sources, id)) return;
    patch({ sources: { ...draft.sources, [id]: { label: '', url: '', enabled: true } } });
    setSourceId('');
  }

  const source = draft?.sources[selectedSource];
  const rule = draft?.rules[selectedSource] || EMPTY_RULE;
  const savedRule = live?.rules[selectedSource] || original?.rules[selectedSource] || EMPTY_RULE;
  const activeWeek = live?.currentWeek || original?.currentWeek || '';
  const unassigned = live?.overview[selectedSource]?.unassigned || 0;
  const patchRule = (change: Partial<SourceRule>) => {
    if (draft) patch({ rules: { ...draft.rules, [selectedSource]: { ...rule, ...change } } });
  };
  const activeEmployee = employee && !rule.queue.includes(employee) ? employee : '';
  const validSource = Boolean(draft && /^[a-z][a-z0-9_-]{0,31}$/.test(sourceId.trim().toLowerCase()) && !Object.hasOwn(draft.sources, sourceId.trim().toLowerCase()));
  const managers = original?.managers || [];
  const available = managers.filter((person) => !rule.queue.includes(person.id));
  const memberName = (id?: string | null) => managers.find((person) => person.id === id)?.name;
  const valid = draft && Object.values(draft.sources).every((source) => source.label.trim()) &&
    Object.entries(draft.rules).every(([id, item]) => item === original?.rules[id] || item.mode !== 'queue' || item.queue.some((uid) => memberName(uid)));
  const ownerLabel = (item: SourceRule) => {
    if (item.mode === 'queue') return memberName(item.nextId) || 'Очередь пуста';
    if (item.mode === 'duty') return memberName(item.duty[activeWeek]) || 'Дежурный не назначен';
    return 'Назначаются вручную';
  };
  const chooseSource = (id: string) => { setSelectedSource(id); setEmployee(''); setWeekOffset(0); };

  function removeDraftSource(id: string) {
    if (!draft || original?.sources[id]) return;
    const sources = { ...draft.sources };
    const routes = { ...draft.routes };
    const rules = { ...draft.rules };
    delete sources[id];
    delete routes[id];
    delete rules[id];
    if (selectedSource === id) chooseSource('corp');
    patch({ sources, routes, rules });
  }

  return (
    <div className="nx-page nx-scroll-y">
      <div className="nx-page-inner" data-wide="">
        <header className="nx-page-head">
          <Link className="nx-icon-btn nx-page-back" aria-label="Назад в «Ещё»" to={paths.more}><ChevronLeft size={20} /></Link>
          <h1>Управление заявками</h1>
          <Link className="nx-ghost nx-page-tools" to={paths.leads}>Открыть заявки</Link>
        </header>
        {!draft || !original ? (error ?
          <div className="nx-state" role="alert"><p>{error}</p><button className="nx-ghost" onClick={() => setReload(reload + 1)}>Повторить</button></div> :
          <div className="nx-state"><Spinner size={22} label="Загружаю настройки заявок" /></div>) : (
          <form className="nld-management" aria-busy={pending} onSubmit={(e) => { e.preventDefault(); save(); }}>
            <div className="nld-management-bar">
              <nav className="nx-segment" aria-label="Раздел управления заявками">
                {SECTIONS.map((item) => <button key={item} type="button" aria-pressed={section === item} onClick={() => setSection(item)}>{item}</button>)}
              </nav>
              {dirty && <div className="nld-inline">
                <button className="nx-ghost" type="button" disabled={pending} onClick={() => {
                  if (!original.sources[selectedSource]) chooseSource('corp');
                  setDraft(original); setError('');
                }}>Отменить правки</button>
                <button className="nx-primary" type="submit" disabled={!valid || pending}>{pending ? 'Сохраняю…' : 'Сохранить настройки'}</button>
              </div>}
            </div>
            {error && <div className="nld-error" role="alert">{error}</div>}
            {section === 'Распределение' ? (
              <div className="nld-rule-layout">
                <div className="nx-label nld-source-select">Сайт или источник
                  <Select label="Сайт или источник" value={selectedSource} onChange={chooseSource}
                    groups={[{ options: Object.entries(draft.sources).map(([id, entry]) => ({ value: id, label: domain(entry.url) || entry.label || id })) }]} />
                </div>
                <aside className="nld-source-rail" aria-label="Выберите сайт для распределения">
                  <h2>Сайты и источники</h2>
                  {Object.entries(draft.sources).map(([id, entry]) => {
                    const config = live?.rules[id] || EMPTY_RULE;
                    const title = domain(entry.url) || entry.label || id;
                    const waiting = live?.overview[id]?.waiting || 0;
                    const currentOwner = ownerLabel(config);
                    const summary = config.mode === 'queue' && config.nextId ? `Следующий · ${currentOwner}` :
                      config.mode === 'duty' && config.currentDutyId ? `Дежурный · ${currentOwner}` : currentOwner;
                    return <button key={id} type="button" aria-pressed={selectedSource === id} className="nld-source-button"
                      onClick={() => chooseSource(id)}>
                      <Globe2 size={18} aria-hidden="true" />
                      <span><strong>{title}</strong><small>{entry.enabled ? summary : 'Приём выключен'}</small></span>
                      {waiting > 0 ? <span className="nld-source-count" aria-label={`Новые заявки: ${waiting}`}>{waiting > 99 ? '99+' : waiting}</span> : <ChevronRight size={15} aria-hidden="true" />}
                    </button>;
                  })}
                </aside>
                <div className="nld-rule-content">
                <section className="nld-panel" aria-labelledby="distribution-heading">
                  <div className="nld-rule-header">
                    <div>
                      <p className="nld-meta">{source?.label || selectedSource}</p>
                      <h2 id="distribution-heading">{domain(source?.url || '') || source?.label || selectedSource}</h2>
                    </div>
                    <Link className="nld-chatlink" to={`${paths.leads}?site=${encodeURIComponent(selectedSource)}&scope=unassigned`}>Без ответственного{unassigned > 0 ? ` · ${unassigned}` : ''} <ChevronRight size={14} aria-hidden="true" /></Link>
                  </div>
                  <div className="nld-current">
                    <CircleDot size={17} aria-hidden="true" />
                    <div><span>{savedRule.mode === 'queue' ? 'Следующая заявка' : savedRule.mode === 'duty' ? 'Дежурный на этой неделе' : 'Действующее распределение'}</span>
                    <strong>{source?.enabled ? ownerLabel(savedRule) : 'Приём выключен'}</strong></div>
                  </div>
                  <div className="nld-rule-label">Как назначать заявки с этого сайта</div>
                  <div className="nx-segment" role="group" aria-label="Способ распределения">
                    {MODES.map((mode) => <button type="button" key={mode.id} aria-pressed={rule.mode === mode.id} disabled={pending} onClick={() => patchRule({ mode: mode.id })}>{mode.label}</button>)}
                  </div>
                  <p className="nld-hint">{rule.mode === 'queue' ? 'Каждая новая заявка передаётся следующему менеджеру. После последнего очередь начинается снова.' :
                    rule.mode === 'duty' ? 'Неделя начинается в понедельник по Москве. При повторном обращении клиента прошлой недели заявку видит и текущий дежурный.' :
                      'Заявки остаются без ответственного, пока сотрудник не возьмёт их или руководитель не назначит менеджера.'}</p>
                </section>
                {rule.mode === 'queue' && (
                  <section className="nld-panel" aria-labelledby="queue-heading">
                    <h2 id="queue-heading">Очередь менеджеров</h2>
                    <p className="nld-hint">{rule.queue !== original.rules[selectedSource]?.queue ? 'После изменения состава очередь начнётся с первого в списке.' :
                      savedRule.nextId && memberName(savedRule.nextId) ? `Следующий · ${memberName(savedRule.nextId)}` : 'Добавьте сотрудников с доступом к «Заявкам».'}</p>
                    <ol className="nld-roster">
                      {rule.queue.map((id, index) => {
                        const name = memberName(id) || 'Сотрудник без доступа';
                        return <li key={id}><div className="nld-roster-entry"><span className="nld-inline">
                          <Avatar name={name} seed={id} src={users[id]?.avatar} person size={24} />{name}
                        </span><div className="nld-inline">
                          <button type="button" className="nx-icon-btn" aria-label={`Поднять: ${name}`} disabled={pending || index === 0} onClick={() => move(rule.queue, index, -1)}><ArrowUp size={16} /></button>
                          <button type="button" className="nx-icon-btn" aria-label={`Опустить: ${name}`} disabled={pending || index === rule.queue.length - 1} onClick={() => move(rule.queue, index, 1)}><ArrowDown size={16} /></button>
                          <button type="button" className="nx-icon-btn nld-remove" aria-label={`Убрать из очереди: ${name}`} disabled={pending} onClick={() => patchRule({ queue: rule.queue.filter((uid) => uid !== id) })}><Trash2 size={16} /></button>
                        </div></div></li>;
                      })}
                    </ol>
                    <div className="nld-inline">
                      <LeadPersonSelect label="Сотрудник для очереди" value={activeEmployee} onChange={setEmployee}
                        placeholder={available.length ? 'Выберите сотрудника' : 'Нет доступных сотрудников'} people={available} disabled={pending} />
                      <button type="button" className="nx-ghost" disabled={pending || !activeEmployee} onClick={() => { patchRule({ queue: [...rule.queue, activeEmployee] }); setEmployee(''); }}><Plus size={16} aria-hidden="true" /> Добавить</button>
                    </div>
                  </section>
                )}
                {rule.mode === 'duty' && (
                  <section className="nld-panel" aria-labelledby="duty-heading">
                    <div className="nld-panel-head"><h2 id="duty-heading">График дежурств</h2>
                      <div className="nld-inline">
                        <button type="button" className="nx-icon-btn" aria-label="Предыдущие недели" onClick={() => setWeekOffset(weekOffset - WEEKS_ON_PAGE)}><ChevronLeft size={16} /></button>
                        <button type="button" className="nx-ghost" disabled={!weekOffset} onClick={() => setWeekOffset(0)}>Текущая неделя</button>
                        <button type="button" className="nx-icon-btn" aria-label="Следующие недели" onClick={() => setWeekOffset(weekOffset + WEEKS_ON_PAGE)}><ChevronRight size={16} /></button>
                      </div>
                    </div>
                    <p className="nld-hint">На неделе без дежурного новые заявки остаются без ответственного.</p>
                    <div className="nld-calendar">
                      {Array.from({ length: WEEKS_ON_PAGE }, (_, index) => {
                        const week = dateAfter(activeWeek, (weekOffset + index) * 7);
                        const id = rule.duty[week];
                        return <div key={week} className="nld-week">
                          <span>{weekLabel(week)}{week === activeWeek && <small>Текущая неделя</small>}</span>
                          <LeadPersonSelect label={`Дежурный · ${weekLabel(week)}`} value={id || ''} disabled={pending}
                            emptyLabel="Дежурный не назначен" unavailable="Сотрудник без доступа" people={managers}
                            onChange={(value) => {
                              const duty = { ...rule.duty };
                              if (value) duty[week] = value; else delete duty[week];
                              patchRule({ duty });
                            }} />
                        </div>;
                      })}
                    </div>
                  </section>
                )}
                </div>
              </div>
            ) : (
              <section className="nld-panel" aria-labelledby="sources-heading">
                <div className="nld-panel-head"><h2 id="sources-heading">Источники заявок</h2></div>
                <p className="nld-hint">Внешняя система передаёт код источника в поле site запроса POST /api/integrations/leads. Чат для карточек можно выбрать отдельно.</p>
                {Object.entries(draft.sources).map(([id, source]) => {
                  const chatId = draft.routes[id];
                  const at = original.lastReceived[id];
                  const edit = (diff: Partial<typeof source>) => patch({ sources: { ...draft.sources, [id]: { ...source, ...diff } } });
                  return <details className="nld-source" key={id} open={original.sources[id] === undefined || undefined}>
                    <summary><strong>{domain(source.url) || source.label || id}</strong><code>{id}</code><span>{source.enabled ? 'Приём включён' : 'Приём выключен'}</span></summary>
                    <div className="nld-source-fields">
                      <label className="nx-label">Название<input className="nx-field" maxLength={80} required value={source.label} disabled={pending} onChange={(e) => edit({ label: e.target.value })} /></label>
                      <label className="nx-label">Адрес сайта<input className="nx-field" type="url" placeholder="https://example.ru" value={source.url} disabled={pending} onChange={(e) => edit({ url: e.target.value })} /></label>
                      <div className="nx-label">Чат для карточек
                        <Select label={`Чат для карточек · ${source.label || id}`} value={chatId || ''} disabled={pending}
                          onChange={(value) => patch({ routes: { ...draft.routes, [id]: value || null } })}
                          groups={[{ options: [
                            { value: '', label: 'Без публикации в чат' },
                            ...(chatId && !options.some((chat) => chat.id === chatId) ? [{ value: chatId, label: original.chats[id]?.title || 'Текущий чат' }] : []),
                            ...options.map((chat) => ({ value: chat.id, label: chat.title })),
                          ] }]} />
                      </div>
                      <label className="nld-inline"><input type="checkbox" checked={source.enabled} disabled={pending} onChange={(e) => edit({ enabled: e.target.checked })} /> Принимать заявки</label>
                      <p className="nld-hint">{at ? `Последняя заявка · ${formatLeadDate(at)} МСК` : 'Заявок от источника пока нет.'}</p>
                      {!original.sources[id] && <div><button className="nx-ghost nld-remove" type="button" disabled={pending} onClick={() => removeDraftSource(id)}>Убрать новый источник</button></div>}
                    </div>
                  </details>;
                })}
                <div className="nld-inline">
                  <input aria-label="Код нового источника" className="nx-field" maxLength={32} value={sourceId} disabled={pending} placeholder="Код, например partner-site"
                    onChange={(e) => setSourceId(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (validSource) addSource(); } }} />
                  <button type="button" className="nx-ghost" disabled={pending || !validSource} onClick={addSource}><Plus size={16} aria-hidden="true" /> Добавить источник</button>
                </div>
              </section>
            )}
          </form>
        )}
      </div>
    </div>
  );
}
