import { useEffect, useState } from 'react';
import {
  AlertCircle, ArrowRight, Bell, Check, ChevronDown, ChevronRight, History, MoreHorizontal, Play, Trash2, Workflow,
} from 'lucide-react';
import { Avatar } from '@/shared/ui/Avatar';
import { displayName, useChatStore } from '@/features/chat';
import { askConfirm, Menu, MenuItem, type MenuAnchor } from '@/shared/ui/overlay';
import { Spinner } from '@/shared/ui/Spinner';
import { showToast } from '@/shared/ui/Toast';
import {
  applyTaskRoute, canManageFolder, folderRoutes, myId, removeTaskRoute, routeOf, routeStep, runTaskRouteAction, saveTaskRouteValues,
  useTasks, type RouteActionDef, type RouteFieldDef, type RouteTemplate, type Task,
} from './api';
import RouteTemplatesSheet from './RouteTemplatesSheet';

function errorText(err: unknown, fallback: string): string {
  if (err && typeof err === 'object' && 'detail' in err) return String((err as { detail?: string }).detail || fallback);
  return err instanceof Error && err.message ? err.message : fallback;
}

const TRUE_STRINGS = ['1', 'true', 'on', 'yes', 'да'];
function isChecked(value: unknown): boolean {
  return value === true || (typeof value !== 'boolean' && TRUE_STRINGS.includes(String(value ?? '').trim().toLowerCase()));
}

function isEmptyField(field: RouteFieldDef, values: Record<string, string | boolean>): boolean {
  if (field.type === 'checkbox') return !isChecked(values[field.id]);
  return !String(values[field.id] ?? '').trim();
}

function whenText(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '';
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const date = d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) });
  return `${date}, ${d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
}

/**
 * Триггер задачи: одно дело проходит этапы и меняет ответственного, не распадаясь
 * на отдельные задачи. Шаблоны живут у папки, запущенный триггер — в metadata.route.
 */
export default function TaskRoutePanel({ task, draft, viewOnly }: { task: Task; draft: boolean; viewOnly: boolean }) {
  const route = routeOf(task);
  const users = useChatStore((s) => s.users);
  const me = myId();
  const listId = task.listId ? String(task.listId) : '';
  const list = useTasks((s) => s.lists.find((l) => l.id === listId));
  const [templates, setTemplates] = useState<RouteTemplate[] | null>(null);
  const [templatesReady, setTemplatesReady] = useState(true);
  const [startMenu, setStartMenu] = useState<MenuAnchor | null>(null);
  const [routeMenu, setRouteMenu] = useState<MenuAnchor | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [values, setValues] = useState<Record<string, string | boolean>>(() => ({ ...(route?.values || {}) }));
  const [comment, setComment] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [routesTick, setRoutesTick] = useState(0);
  const [setupOpen, setSetupOpen] = useState(false);

  const hasRoute = Boolean(route);
  const canManageRoutes = Boolean(list && (canManageFolder(list) || list.sharedLevel === 'edit'));
  const serverValuesKey = JSON.stringify(route?.values || {});

  useEffect(() => {
    if (draft || !listId) return undefined;
    const onChanged = (event: Event) => {
      if (String((event as CustomEvent).detail || '') === listId) setRoutesTick((n) => n + 1);
    };
    window.addEventListener('nx:routes-changed', onChanged);
    return () => window.removeEventListener('nx:routes-changed', onChanged);
  }, [draft, listId]);

  useEffect(() => {
    if (draft || !listId || hasRoute) {
      if (!hasRoute) { setTemplates(null); setTemplatesReady(true); }
      return undefined;
    }
    let alive = true;
    setTemplates(null);
    folderRoutes(listId)
      .then((res) => {
        if (!alive) return;
        setTemplates(res.templates || []);
        setTemplatesReady(res.ready !== false);
      })
      .catch(() => { if (alive) { setTemplates([]); setTemplatesReady(false); } });
    return () => { alive = false; };
  }, [draft, listId, hasRoute, routesTick]);

  useEffect(() => {
    setValues({ ...(route?.values || {}) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id, route?.stepId, route?.completed, serverValuesKey]);

  useEffect(() => {
    setComment('');
    setAttempted(false);
    setError('');
  }, [task.id, route?.stepId]);

  const currentStep = route ? routeStep(route) : null;
  const currentIndex = route && currentStep ? route.steps.findIndex((s) => s.id === currentStep.id) : -1;
  const completed = Boolean(route?.completed);
  const stepAssignee = currentStep?.assigneeId || '';
  const canAct = !viewOnly && !completed && Boolean(currentStep) && (
    !stepAssignee
    || stepAssignee === me
    || me === String(task.authorId || '')
    || me === String(task.assignedById || '')
    || (list?.creatorId ? String(list.creatorId) === me : false)
  );
  const canRemove = !viewOnly && Boolean(route) && (
    me === String(task.authorId || '')
    || me === String(task.assignedById || '')
    || (list?.creatorId ? String(list.creatorId) === me : false)
  );

  const fields = currentStep?.fields || [];
  const missingFields = fields.filter((f) => f.required && isEmptyField(f, values));
  const missingIds = new Set((attempted ? missingFields : []).map((f) => f.id));
  const history = Array.isArray(route?.history) ? [...route!.history].reverse() : [];

  const userName = (id?: string | null) => {
    if (!id) return '';
    if (id === me) return 'Вы';
    return displayName(users[id]) || 'Сотрудник';
  };

  const commitValues = async (next: Record<string, string | boolean>) => {
    setValues(next);
    try {
      await saveTaskRouteValues(task.id, next);
      setError('');
    } catch (err) {
      const msg = errorText(err, 'Не удалось сохранить значения полей');
      setError(msg);
      setValues({ ...(route?.values || {}) });
      showToast(msg, 'error');
    }
  };

  const start = async (template: RouteTemplate) => {
    setStartMenu(null);
    if (busy) return;
    setBusy('start');
    setError('');
    try {
      await applyTaskRoute(task.id, template.id);
      showToast(`Триггер «${template.name}» запущен`, 'success');
    } catch (err) {
      const msg = errorText(err, 'Не удалось запустить триггер');
      setError(msg);
      showToast(msg, 'error');
    } finally {
      setBusy('');
    }
  };

  const runAction = async (action: RouteActionDef) => {
    if (!canAct || busy) return;
    setAttempted(true);
    if (missingFields.length) {
      setError(`Заполните обязательные поля: ${missingFields.map((f) => f.label).join(', ')}`);
      return;
    }
    setBusy(action.id);
    setError('');
    try {
      await runTaskRouteAction(task.id, action.id, values, comment);
      setComment('');
      setAttempted(false);
      showToast(`«${action.label}» — готово`, 'success');
    } catch (err) {
      const msg = errorText(err, 'Не удалось выполнить действие');
      setError(msg);
      showToast(msg, 'error');
    } finally {
      setBusy('');
    }
  };

  const remove = async () => {
    setRouteMenu(null);
    if (busy) return;
    const ok = await askConfirm({
      title: `Снять триггер «${route?.name || ''}»?`,
      text: 'Задача останется на месте, история триггера и его поля будут удалены.',
      confirm: 'Снять триггер', tone: 'danger',
    });
    if (!ok) return;
    setBusy('remove');
    setError('');
    try {
      await removeTaskRoute(task.id);
      showToast('Триггер снят', 'info');
    } catch (err) {
      const msg = errorText(err, 'Не удалось снять триггер');
      setError(msg);
      showToast(msg, 'error');
    } finally {
      setBusy('');
    }
  };

  if (draft) return null;

  const startShell = (text: string, action?: React.ReactNode, loadingState = false) => (
    <section className="ntr-panel ntr-start" aria-label="Триггер задачи">
      <div className="ntr-start-row">
        <span className="ntr-icon" aria-hidden="true">{loadingState ? <Spinner size={16} /> : <Workflow size={17} />}</span>
        <div className="ntr-start-text">
          <b>Триггер задачи</b>
          <span>{text}</span>
        </div>
        {action}
      </div>
    </section>
  );

  if (!route) {
    if (!listId) return startShell('Сначала выберите папку задачи — триггеры живут в папках.');
    if (!list) return startShell('Загружаю папку задачи…', undefined, true);
    if (viewOnly) return startShell('Папка открыта только для просмотра — запустить триггер может участник с правом правки.');
    if (templates === null) return startShell('Загружаю триггеры папки…', undefined, true);
    if (templatesReady === false) return startShell('Не удалось загрузить триггеры папки — проверьте связь с сервером.');
    if (!templates.length) {
      if (!canManageRoutes) {
        return startShell(`В папке «${list.name}» пока нет триггеров. Создатель папки или участник с правом правки может настроить их в меню папки «Триггеры задач».`);
      }
      return (
        <>
          {startShell(
            `В папке «${list.name}» пока нет триггеров — соберите этапы, и дело пойдёт по ним.`,
            <button type="button" className="nx-primary ntr-start-btn" onClick={() => setSetupOpen(true)}>
              <Workflow size={14} aria-hidden="true" />
              Настроить триггер
            </button>,
          )}
          {setupOpen && <RouteTemplatesSheet list={list} onClose={() => setSetupOpen(false)} />}
        </>
      );
    }
    return (
      <>
        {startShell(
          'Проведите дело по этапам — с ответственными, полями и передачей дальше.',
          <button
            type="button"
            className="nx-primary ntr-start-btn"
            disabled={busy === 'start'}
            aria-haspopup="menu"
            aria-expanded={Boolean(startMenu)}
            onClick={(e) => setStartMenu(startMenu ? null : { element: e.currentTarget, align: 'end' })}
          >
            {busy === 'start' ? <Spinner size={14} /> : <Play size={14} aria-hidden="true" />}
            Запустить триггер
          </button>,
        )}
        {startMenu && (
          <Menu anchor={startMenu} label="Выберите триггер" onClose={() => setStartMenu(null)}>
            {templates.map((t) => (
              <MenuItem key={t.id} icon={<Workflow size={15} aria-hidden="true" />} onSelect={() => void start(t)}>
                <span className="ntr-menu-tpl">
                  <b>{t.name}</b>
                  <small>{t.steps.length} {t.steps.length === 1 ? 'этап' : t.steps.length < 5 ? 'этапа' : 'этапов'}</small>
                </span>
              </MenuItem>
            ))}
          </Menu>
        )}
        {error && <div className="ntr-panel ntr-panel-plain"><p className="ntr-error" role="alert"><AlertCircle size={14} aria-hidden="true" />{error}</p></div>}
        {setupOpen && <RouteTemplatesSheet list={list} onClose={() => setSetupOpen(false)} />}
      </>
    );
  }

  const assigneeName = stepAssignee ? userName(stepAssignee) : '';
  const currentTitle = completed ? 'Триггер завершён' : `Этап ${currentIndex + 1} из ${route.steps.length}`;

  return (
    <section className="ntr-panel" aria-label={`Триггер: ${route.name}`} data-completed={completed || undefined}>
      <header className="ntr-head">
        <span className="ntr-icon" aria-hidden="true">{completed ? <Check size={17} /> : <Workflow size={17} />}</span>
        <div className="ntr-title">
          <b title={route.name}>{route.name}</b>
          <span>{currentTitle}{!completed && currentStep ? ` · ${currentStep.title}` : ''}</span>
        </div>
        {canRemove && (
          <button
            type="button"
            className="nx-icon-btn ntr-more"
            aria-label="Опции триггера"
            aria-haspopup="menu"
            aria-expanded={Boolean(routeMenu)}
            onClick={(e) => setRouteMenu(routeMenu ? null : { element: e.currentTarget, align: 'end' })}
          >
            <MoreHorizontal size={16} aria-hidden="true" />
          </button>
        )}
      </header>
      {routeMenu && (
        <Menu anchor={routeMenu} label={route.name} onClose={() => setRouteMenu(null)}>
          <MenuItem icon={<Trash2 size={16} />} tone="danger" onSelect={() => void remove()}>Снять триггер</MenuItem>
        </Menu>
      )}

      <ol className="ntr-steps" aria-label="Этапы триггера">
        {route.steps.map((step, i) => {
          const state = completed || i < currentIndex ? 'done' : i === currentIndex ? 'current' : 'next';
          return (
            <li key={step.id} className="ntr-step" data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
              <span className="ntr-step-dot" aria-hidden="true">{state === 'done' ? <Check size={12} strokeWidth={3} /> : i + 1}</span>
              <span className="ntr-step-title" title={step.title}>{step.title}</span>
            </li>
          );
        })}
      </ol>

      {completed ? (
        <div className="ntr-complete">
          <span className="ntr-complete-ic" aria-hidden="true"><Check size={15} strokeWidth={3} /></span>
          <div>
            <b>Все этапы пройдены</b>
            <span>{route.completedAt ? `Завершён ${whenText(route.completedAt)}` : 'Триггер закрыт'}</span>
          </div>
        </div>
      ) : currentStep && (
        <div className="ntr-current">
          <div className="ntr-current-head">
            <div className="ntr-current-title">
              <span className="ntr-kicker">Текущий этап</span>
              <h3>{currentStep.title}</h3>
            </div>
            <span className="ntr-assignee" data-self={stepAssignee === me || undefined}>
              {stepAssignee ? (
                <>
                  <Avatar name={displayName(users[stepAssignee]) || '?'} seed={stepAssignee} src={users[stepAssignee]?.avatar} person size={22} />
                  <span>{assigneeName}</span>
                </>
              ) : <span>Ответственный не назначен</span>}
            </span>
          </div>

          {currentStep.instructions && <p className="ntr-instructions">{currentStep.instructions}</p>}

          {fields.length > 0 && (
            <div className="ntr-fields">
              {fields.map((field) => {
                const val = values[field.id];
                const missing = missingIds.has(field.id);
                const disabled = !canAct || Boolean(busy);
                if (field.type === 'checkbox') {
                  const checked = isChecked(val);
                  const notifyNames = (field.triggerNotify || []).map((id) => userName(id)).filter(Boolean);
                  return (
                    <div key={field.id} className="ntr-field" data-type="checkbox" data-missing={missing || undefined}>
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        disabled={disabled}
                        className="ntr-check"
                        onClick={() => { const next = { ...values, [field.id]: !checked }; void commitValues(next); }}
                      >
                        <span className="ntr-check-box" aria-hidden="true">{checked && <Check size={12} strokeWidth={3} />}</span>
                        <span className="ntr-check-label">{field.label}{field.required && <i aria-hidden="true"> *</i>}</span>
                      </button>
                      {notifyNames.length > 0 && (
                        <span className="ntr-trigger-hint"><Bell size={11} aria-hidden="true" />при отметке уведомим: {notifyNames.join(', ')}</span>
                      )}
                    </div>
                  );
                }
                const isDate = field.type === 'date';
                return (
                  <label key={field.id} className="ntr-field" data-missing={missing || undefined}>
                    <span className="ntr-field-label">{field.label}{field.required && <i aria-hidden="true"> *</i>}</span>
                    <input
                      className="ntr-input"
                      type={isDate ? 'date' : 'text'}
                      value={String(val ?? '')}
                      placeholder={isDate ? '' : `Введите: ${field.label.toLowerCase()}`}
                      disabled={disabled}
                      aria-required={field.required || undefined}
                      aria-invalid={missing || undefined}
                      onChange={(e) => {
                        const next = { ...values, [field.id]: e.target.value };
                        setValues(next);
                        if (isDate) void commitValues(next);
                      }}
                      onBlur={(e) => {
                        if (!isDate && String(val ?? '') !== e.target.value) void commitValues({ ...values, [field.id]: e.target.value });
                      }}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.blur(); } }}
                    />
                  </label>
                );
              })}
            </div>
          )}

          {!canAct && (
            <p className="ntr-locked">
              {viewOnly ? 'Папка открыта только для просмотра.' : assigneeName
                ? `Этот этап ведёт ${assigneeName}. Вы можете смотреть ход дела.`
                : 'Нет прав менять этот этап.'}
            </p>
          )}

          <div className="ntr-transition">
            <input
              className="ntr-input ntr-comment"
              type="text"
              value={comment}
              maxLength={1000}
              disabled={!canAct || Boolean(busy)}
              placeholder="Комментарий к переходу (необязательно)"
              aria-label="Комментарий к переходу"
              onChange={(e) => setComment(e.target.value)}
            />
            <div className="ntr-actions" role="group" aria-label="Действия этапа">
              {(currentStep.actions || []).map((action, i) => {
                const tone = action.tone && action.tone !== 'default' ? action.tone : (currentStep.actions.length === 1 ? 'primary' : 'default');
                const primary = tone === 'primary';
                const danger = tone === 'danger';
                const busyNow = busy === action.id;
                return (
                  <button
                    key={action.id}
                    type="button"
                    className={`ntr-action${primary ? ' nx-primary' : danger ? ' ntr-action-danger' : ' nx-ghost'}`}
                    disabled={!canAct || Boolean(busy)}
                    onClick={() => void runAction(action)}
                    title={action.nextStepId ? undefined : 'Завершить триггер'}
                  >
                    {busyNow ? <Spinner size={14} /> : primary ? (i === 0 ? <ArrowRight size={15} aria-hidden="true" /> : <Check size={15} aria-hidden="true" />) : null}
                    {action.label}
                  </button>
                );
              })}
            </div>
          </div>

          {error && <p className="ntr-error" role="alert"><AlertCircle size={14} aria-hidden="true" />{error}</p>}
        </div>
      )}

      <footer className="ntr-foot">
        <button type="button" className="ntr-history-toggle" aria-expanded={historyOpen} onClick={() => setHistoryOpen((v) => !v)}>
          {historyOpen ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
          <History size={14} aria-hidden="true" />
          История переходов{history.length ? ` · ${history.length}` : ''}
        </button>
        {route.startedAt && (
          <span className="ntr-started">Запущен {whenText(route.startedAt)}{route.startedBy ? ` · ${userName(route.startedBy)}` : ''}</span>
        )}
      </footer>
      {historyOpen && (
        <ol className="ntr-history">
          {!history.length && <li className="ntr-history-empty">Переходов ещё не было.</li>}
          {history.map((entry) => (
            <li key={entry.id} className="ntr-history-item">
              <span className="ntr-history-dot" aria-hidden="true" />
              <div className="ntr-history-body">
                <b>{entry.actionLabel}</b>
                <span>
                  {entry.byName || userName(entry.by)} · {whenText(entry.at)}
                </span>
                {entry.fromStepTitle || entry.toStepTitle ? (
                  <span className="ntr-history-route">
                    {entry.fromStepTitle && <span>{entry.fromStepTitle}</span>}
                    {entry.fromStepTitle && entry.toStepTitle && <ArrowRight size={11} aria-hidden="true" />}
                    {entry.toStepTitle && <span>{entry.toStepTitle}</span>}
                  </span>
                ) : null}
                {entry.comment && <p>{entry.comment}</p>}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
