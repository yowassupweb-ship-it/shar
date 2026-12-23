import { useEffect, useMemo, useState } from 'react';
import {
  ArrowDown, ArrowRight, ArrowUp, Bell, Check, ChevronDown, Pencil, Plus, Trash2, Workflow, X,
} from 'lucide-react';
import { Avatar } from '@/shared/ui/Avatar';
import { displayName, useChatStore } from '@/features/chat';
import { askConfirm, Menu, Sheet } from '@/shared/ui/overlay';
import { Select } from '@/shared/ui/Select';
import { Spinner } from '@/shared/ui/Spinner';
import { showToast } from '@/shared/ui/Toast';
import { createFolderRoute, deleteFolderRoute, folderRoutes, myId, updateFolderRoute, type RouteActionDef, type RouteFieldDef, type RouteStepDef, type RouteTemplate, type TaskList } from './api';

const uid = (prefix: string) => `${prefix}_${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-3)}`;

interface TemplateDraft {
  id: string | null;
  name: string;
  description: string;
  steps: RouteStepDef[];
}

function blankStep(): RouteStepDef {
  return {
    id: uid('s'), title: '', assigneeId: null, instructions: '', fields: [],
    actions: [{ id: uid('a'), label: 'Завершить', nextStepId: null, tone: 'primary' }],
  };
}

function draftOf(template: RouteTemplate): TemplateDraft {
  return {
    id: template.id,
    name: template.name,
    description: template.description || '',
    steps: (template.steps || []).map((step) => ({
      ...step,
      fields: (step.fields || []).map((f) => ({ ...f })),
      actions: (step.actions || []).map((a) => ({ ...a })),
    })),
  };
}

function errText(err: unknown, fallback: string): string {
  if (err && typeof err === 'object' && 'detail' in err) return String((err as { detail?: string }).detail || fallback);
  return err instanceof Error && err.message ? err.message : fallback;
}

const EMPTY_IDS: string[] = [];

function UsersMultiSelect({ value, onChange, label }: { value: string[]; onChange: (ids: string[]) => void; label: string }) {
  const users = useChatStore((s) => s.users);
  const me = myId();
  const [anchor, setAnchor] = useState<{ element: HTMLButtonElement; align: 'start' } | null>(null);
  const [query, setQuery] = useState('');
  const selected = value ?? EMPTY_IDS;
  const people = useMemo(() => {
    const q = query.trim().toLowerCase();
    return Object.values(users)
      .filter((u) => !q || displayName(u).toLowerCase().includes(q))
      .sort((a, b) => Number(selected.includes(String(b.id))) - Number(selected.includes(String(a.id)))
        || Number(String(b.id) === me) - Number(String(a.id) === me) || displayName(a).localeCompare(displayName(b), 'ru'));
  }, [users, query, selected, me]);
  const toggle = (id: string) => onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  const names = selected.map((id) => (id === me ? 'Вы' : displayName(users[id]) || 'Сотрудник'));
  const text = !names.length ? 'Не уведомлять' : names.length === 1 ? names[0] : `${names.length} сотрудника`;
  return (
    <>
      <button
        type="button"
        className="nx-select ntr-multi-select"
        data-empty={names.length ? undefined : 'true'}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={Boolean(anchor)}
        onClick={(e) => { setQuery(''); setAnchor(anchor ? null : { element: e.currentTarget, align: 'start' }); }}
      >
        <span className="nx-select-display"><Bell size={14} aria-hidden="true" /><span className="nx-select-value">{text}</span></span>
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      {anchor && (
        <Menu
          anchor={anchor}
          label={label}
          onClose={() => setAnchor(null)}
          minWidth={Math.max(240, anchor.element.getBoundingClientRect().width)}
          search={{ label: 'Найти сотрудника', value: query, onChange: setQuery }}
        >
          {!people.length && <div className="nx-menu-label" role="status">Ничего не найдено</div>}
          {people.map((u) => {
            const id = String(u.id);
            const on = selected.includes(id);
            return (
              <button
                key={id}
                type="button"
                role="menuitemcheckbox"
                aria-checked={on}
                className="nx-menu-item ntr-people-item"
                onClick={() => toggle(id)}
              >
                <span className={on ? 'ntr-people-check' : 'nx-menu-blank'} aria-hidden="true">{on && <Check size={14} />}</span>
                <Avatar name={displayName(u)} seed={id} src={u.avatar} person size={22} />
                <span>{displayName(u)}{id === me ? ' (вы)' : ''}</span>
              </button>
            );
          })}
          <div className="nx-menu-sep" />
          <button type="button" className="nx-menu-item" onClick={() => setAnchor(null)}>
            <span className="nx-menu-blank" aria-hidden="true" />
            <span>Готово</span>
          </button>
        </Menu>
      )}
    </>
  );
}

/**
 * «Триггеры папки»: создатель папки собирает шаблоны этапов (ответственный, поля,
 * действия-переходы, уведомление по чекбоксу). Запускается триггер в самой задаче.
 */
export default function RouteTemplatesSheet({ list, onClose }: { list: TaskList; onClose: () => void }) {
  const users = useChatStore((s) => s.users);
  const me = myId();
  const [templates, setTemplates] = useState<RouteTemplate[] | null>(null);
  const [ready, setReady] = useState(true);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<TemplateDraft | null>(null);
  const [saveError, setSaveError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    folderRoutes(list.id)
      .then((res) => {
        if (!alive) return;
        setTemplates(res.templates || []);
        setReady(res.ready !== false);
      })
      .catch((err) => { if (alive) { setTemplates([]); setError(errText(err, 'Не удалось загрузить триггеры')); } });
    return () => { alive = false; };
  }, [list.id]);

  const userGroups = useMemo(() => {
    const people = Object.values(users).sort((a, b) => Number(String(b.id) === me) - Number(String(a.id) === me)
      || displayName(a).localeCompare(displayName(b), 'ru'));
    return [{
      options: [
        { value: '', label: 'Не назначен' },
        ...people.map((u) => ({ value: String(u.id), label: `${displayName(u)}${String(u.id) === me ? ' (вы)' : ''}` })),
      ],
    }];
  }, [users, me]);

  const stepOptions = useMemo(() => {
    const steps = draft?.steps || [];
    return [{ options: [
      { value: '', label: 'Завершить триггер' },
      ...steps.map((s, i) => ({ value: s.id, label: `Этап ${i + 1}: ${s.title.trim() || 'Без названия'}` })),
    ] }];
  }, [draft?.steps]);

  const startNew = () => {
    setSaveError('');
    setDraft({ id: null, name: '', description: '', steps: [blankStep()] });
  };

  const edit = (t: RouteTemplate) => {
    setSaveError('');
    setDraft(draftOf(t));
  };

  const patchDraft = (patch: Partial<TemplateDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const patchStep = (index: number, patch: Partial<RouteStepDef>) => setDraft((d) => (
    d ? { ...d, steps: d.steps.map((s, i) => (i === index ? { ...s, ...patch } : s)) } : d
  ));
  const moveStep = (index: number, dir: -1 | 1) => setDraft((d) => {
    if (!d) return d;
    const target = index + dir;
    if (target < 0 || target >= d.steps.length) return d;
    const steps = [...d.steps];
    [steps[index], steps[target]] = [steps[target], steps[index]];
    return { ...d, steps };
  });
  const removeStep = (index: number) => setDraft((d) => {
    if (!d || d.steps.length <= 1) return d;
    const removed = d.steps[index];
    const steps = d.steps.filter((_, i) => i !== index).map((s) => ({
      ...s,
      actions: s.actions.map((a) => (a.nextStepId === removed.id ? { ...a, nextStepId: null } : a)),
    }));
    return { ...d, steps };
  });
  const addStep = () => setDraft((d) => (d ? { ...d, steps: [...d.steps, blankStep()] } : d));

  const patchField = (si: number, fi: number, patch: Partial<RouteFieldDef>) => setDraft((d) => {
    if (!d) return d;
    const step = d.steps[si];
    const fields = step.fields.map((f, i) => {
      if (i !== fi) return f;
      const next = { ...f, ...patch };
      if (next.type !== 'checkbox') { delete next.triggerNotify; delete next.triggerMessage; }
      return next;
    });
    return { ...d, steps: d.steps.map((s, i) => (i === si ? { ...s, fields } : s)) };
  });
  const addField = (si: number) => {
    const field: RouteFieldDef = { id: uid('f'), label: '', type: 'text', required: false };
    setDraft((d) => (d ? { ...d, steps: d.steps.map((s, i) => (i === si ? { ...s, fields: [...s.fields, field] } : s)) } : d));
  };
  const removeField = (si: number, fi: number) => patchStep(si, {
    fields: draft!.steps[si].fields.filter((_, i) => i !== fi),
  });

  const patchAction = (si: number, ai: number, patch: Partial<RouteActionDef>) => patchStep(si, {
    actions: draft!.steps[si].actions.map((a, i) => (i === ai ? { ...a, ...patch } : a)),
  });
  const addAction = (si: number) => patchStep(si, {
    actions: [...draft!.steps[si].actions, { id: uid('a'), label: '', nextStepId: null, tone: 'default' }],
  });
  const removeAction = (si: number, ai: number) => {
    const actions = draft!.steps[si].actions;
    if (actions.length <= 1) return;
    patchStep(si, { actions: actions.filter((_, i) => i !== ai) });
  };

  const validate = (d: TemplateDraft): string => {
    if (!d.name.trim()) return 'Укажите название триггера.';
    if (!d.steps.length) return 'Добавьте хотя бы один этап.';
    for (let i = 0; i < d.steps.length; i++) {
      const step = d.steps[i];
      if (!step.title.trim()) return `У этапа ${i + 1} нет названия.`;
      if (!step.actions.length) return `У этапа ${i + 1} должно быть хотя бы одно действие.`;
      for (const field of step.fields) {
        if (!field.label.trim()) return `У этапа ${i + 1} есть поле без названия.`;
      }
      for (const action of step.actions) {
        if (!action.label.trim()) return `У этапа ${i + 1} есть действие без названия.`;
        if (action.nextStepId && !d.steps.some((s) => s.id === action.nextStepId)) {
          return `Действие «${action.label}» ведёт на несуществующий этап.`;
        }
      }
    }
    return '';
  };

  const save = async () => {
    if (!draft || busy) return;
    const invalid = validate(draft);
    if (invalid) { setSaveError(invalid); return; }
    setBusy(true);
    setSaveError('');
    const payload = {
      name: draft.name.trim(),
      description: draft.description.trim(),
      steps: draft.steps.map((step) => ({
        ...step,
        title: step.title.trim(),
        instructions: (step.instructions || '').trim(),
        fields: step.fields.map((f) => ({
          ...f,
          label: f.label.trim(),
          ...(f.type === 'checkbox' && f.triggerNotify?.length ? { triggerNotify: f.triggerNotify } : {}),
          ...(f.type === 'checkbox' && f.triggerMessage?.trim() ? { triggerMessage: f.triggerMessage.trim() } : {}),
        })),
        actions: step.actions.map((a) => ({ ...a, label: a.label.trim(), nextStepId: a.nextStepId || null })),
      })),
    };
    try {
      const saved = draft.id
        ? await updateFolderRoute(list.id, draft.id, payload)
        : await createFolderRoute(list.id, payload);
      setTemplates((cur) => {
        const items = cur || [];
        return draft.id ? items.map((t) => (t.id === saved.id ? saved : t)) : [...items, saved];
      });
      setDraft(null);
      showToast(draft.id ? 'Триггер сохранён' : 'Триггер создан', 'success');
    } catch (err) {
      const msg = errText(err, 'Не удалось сохранить триггер');
      setSaveError(msg);
      showToast(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (t: RouteTemplate) => {
    const ok = await askConfirm({
      title: `Удалить триггер «${t.name}»?`,
      text: 'Уже запущенные по нему задачи продолжат работать по своей копии шаблона; новый триггер по нему запустить будет нельзя.',
      confirm: 'Удалить', tone: 'danger',
    });
    if (!ok) return;
    try {
      await deleteFolderRoute(list.id, t.id);
      setTemplates((cur) => (cur || []).filter((x) => x.id !== t.id));
      showToast('Триггер удалён', 'info');
    } catch (err) {
      showToast(errText(err, 'Не удалось удалить триггер'), 'error');
    }
  };

  const footer = draft ? (
    <>
      <button type="button" className="nx-ghost" disabled={busy} onClick={() => { setDraft(null); setSaveError(''); }}>Назад</button>
      <button type="button" className="nx-primary" disabled={busy} onClick={() => void save()}>
        {busy ? <Spinner size={14} /> : <Check size={15} aria-hidden="true" />} Сохранить
      </button>
    </>
  ) : (
    <>
      <button type="button" className="nx-ghost" onClick={onClose}>Закрыть</button>
      <button type="button" className="nx-primary" disabled={!ready || templates === null} onClick={startNew}>
        <Plus size={15} aria-hidden="true" /> Новый триггер
      </button>
    </>
  );

  return (
    <Sheet
      title={draft ? (draft.id ? 'Редактирование триггера' : 'Новый триггер') : `Триггеры папки «${list.name}»`}
      onClose={onClose}
      busy={busy}
      footer={footer}
      wide
    >
      {draft ? (
        <div className="ntr-editor">
          <label className="ntr-form-field">
            <span>Название триггера</span>
            <input
              className="ntr-input"
              value={draft.name}
              maxLength={120}
              autoFocus
              placeholder="Например: Возврат клиенту"
              onChange={(e) => patchDraft({ name: e.target.value })}
            />
          </label>
          <label className="ntr-form-field">
            <span>Описание <i>· необязательно</i></span>
            <textarea
              className="ntr-input ntr-textarea"
              value={draft.description}
              maxLength={1000}
              rows={2}
              placeholder="Коротко: когда запускать этот триггер"
              onChange={(e) => patchDraft({ description: e.target.value })}
            />
          </label>

          <div className="ntr-steps-edit">
            <div className="ntr-block-head">
              <b>Этапы</b>
              <span>Ответственный, поля и действия-переходы</span>
            </div>
            {draft.steps.map((step, si) => (
              <section key={step.id} className="ntr-step-card" aria-label={`Этап ${si + 1}`}>
                <header className="ntr-step-card-head">
                  <span className="ntr-step-num">{si + 1}</span>
                  <input
                    className="ntr-input ntr-step-title-input"
                    value={step.title}
                    maxLength={160}
                    placeholder="Название этапа — например, «Проверка возврата»"
                    aria-label={`Название этапа ${si + 1}`}
                    onChange={(e) => patchStep(si, { title: e.target.value })}
                  />
                  <button type="button" className="nx-icon-btn" disabled={si === 0} onClick={() => moveStep(si, -1)} aria-label="Поднять этап" title="Выше"><ArrowUp size={15} /></button>
                  <button type="button" className="nx-icon-btn" disabled={si === draft.steps.length - 1} onClick={() => moveStep(si, 1)} aria-label="Опустить этап" title="Ниже"><ArrowDown size={15} /></button>
                  <button type="button" className="nx-icon-btn ntr-danger-btn" disabled={draft.steps.length <= 1} onClick={() => removeStep(si)} aria-label="Удалить этап" title="Удалить этап"><Trash2 size={15} /></button>
                </header>

                <div className="ntr-edit-grid">
                  <div className="ntr-form-field">
                    <span>Ответственный</span>
                    <Select
                      value={step.assigneeId || ''}
                      onChange={(value) => patchStep(si, { assigneeId: value || null })}
                      groups={userGroups}
                      label={`Ответственный за этап ${si + 1}`}
                      placeholder="Не назначен"
                      searchLabel="Найти сотрудника"
                    />
                  </div>
                  <label className="ntr-form-field">
                    <span>Инструкция <i>· необязательно</i></span>
                    <textarea
                      className="ntr-input ntr-textarea"
                      value={step.instructions || ''}
                      maxLength={1000}
                      rows={2}
                      placeholder="Что сделать на этом этапе"
                      onChange={(e) => patchStep(si, { instructions: e.target.value })}
                    />
                  </label>
                </div>

                <div className="ntr-subblock">
                  <div className="ntr-subhead">
                    <b>Поля этапа</b>
                    <button type="button" className="nx-ghost ntr-add-btn" onClick={() => addField(si)}><Plus size={14} /> Поле</button>
                  </div>
                  {!step.fields.length && <p className="ntr-hint">Полей нет — этап можно завершить сразу.</p>}
                  {step.fields.map((field, fi) => (
                    <div key={field.id} className="ntr-field-edit">
                      <div className="ntr-field-row">
                        <input
                          className="ntr-input"
                          value={field.label}
                          maxLength={120}
                          placeholder="Название поля — например, «Дата исполнения»"
                          aria-label="Название поля"
                          onChange={(e) => patchField(si, fi, { label: e.target.value })}
                        />
                        <Select
                          value={field.type}
                          onChange={(value) => patchField(si, fi, { type: value as RouteFieldDef['type'] })}
                          groups={[{ options: [
                            { value: 'text', label: 'Текст' },
                            { value: 'date', label: 'Дата' },
                            { value: 'checkbox', label: 'Чекбокс' },
                          ] }]}
                          label="Тип поля"
                          compactMenu
                          className="ntr-type-select"
                        />
                        <label className="ntr-req-toggle">
                          <input
                            type="checkbox"
                            checked={Boolean(field.required)}
                            onChange={(e) => patchField(si, fi, { required: e.target.checked })}
                          />
                          <span>Обязательное</span>
                        </label>
                        <button type="button" className="nx-icon-btn ntr-danger-btn" onClick={() => removeField(si, fi)} aria-label="Удалить поле" title="Удалить поле"><X size={15} /></button>
                      </div>
                      {field.type === 'checkbox' && (
                        <div className="ntr-trigger-edit">
                          <div className="ntr-form-field">
                            <span><Bell size={12} aria-hidden="true" /> Уведомить при отметке</span>
                            <UsersMultiSelect
                              value={field.triggerNotify || []}
                              onChange={(ids) => patchField(si, fi, { triggerNotify: ids })}
                              label="Кому отправить уведомление при отметке чекбокса"
                            />
                          </div>
                          <label className="ntr-form-field">
                            <span>Текст уведомления <i>· необязательно</i></span>
                            <input
                              className="ntr-input"
                              value={field.triggerMessage || ''}
                              maxLength={500}
                              placeholder="Например: Документ согласован — сформируйте чек"
                              onChange={(e) => patchField(si, fi, { triggerMessage: e.target.value })}
                            />
                          </label>
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                <div className="ntr-subblock">
                  <div className="ntr-subhead">
                    <b>Действия этапа</b>
                    <button type="button" className="nx-ghost ntr-add-btn" onClick={() => addAction(si)}><Plus size={14} /> Действие</button>
                  </div>
                  {step.actions.map((action, ai) => (
                    <div key={action.id} className="ntr-field-row ntr-action-row">
                      <input
                        className="ntr-input"
                        value={action.label}
                        maxLength={80}
                        placeholder="Надпись на кнопке — например, «Передать Диденко»"
                        aria-label="Название действия"
                        onChange={(e) => patchAction(si, ai, { label: e.target.value })}
                      />
                      <Select
                        value={action.nextStepId || ''}
                        onChange={(value) => patchAction(si, ai, { nextStepId: value || null })}
                        groups={stepOptions}
                        label="Куда ведёт действие"
                        className="ntr-next-select"
                      />
                      <Select
                        value={action.tone || 'default'}
                        onChange={(value) => patchAction(si, ai, { tone: value as RouteActionDef['tone'] })}
                        groups={[{ options: [
                          { value: 'default', label: 'Обычное' },
                          { value: 'primary', label: 'Основное' },
                          { value: 'danger', label: 'Опасное' },
                        ] }]}
                        label="Вид кнопки"
                        compactMenu
                        className="ntr-tone-select"
                      />
                      <button type="button" className="nx-icon-btn ntr-danger-btn" disabled={step.actions.length <= 1} onClick={() => removeAction(si, ai)} aria-label="Удалить действие" title="Удалить действие"><X size={15} /></button>
                    </div>
                  ))}
                </div>
              </section>
            ))}
            <button type="button" className="nx-ghost ntr-add-step" onClick={addStep}><Plus size={15} /> Добавить этап</button>
          </div>
          {saveError && <p className="ntr-error" role="alert">{saveError}</p>}
        </div>
      ) : (
        <div className="ntr-sheet">
          <p className="ntr-sheet-note">
            Триггер — это этапы одного дела: кто ведёт этап, какие поля заполнить и куда передать дальше.
            Шаблон живёт в папке, а запускается в задаче из неё — задача остаётся одной карточкой.
          </p>
          {!ready && (
            <p className="ntr-error" role="alert">Хранилище настроек недоступно — проверьте соединение с сервером.</p>
          )}
          {error && <p className="ntr-error" role="alert">{error}</p>}
          {templates === null && <div className="ntr-loading"><Spinner size={18} /> Загружаю триггеры…</div>}
          {templates !== null && !templates.length && ready && !error && (
            <div className="ntr-empty">
              <span className="ntr-empty-icon" aria-hidden="true"><Workflow size={24} /></span>
              <b>Триггеров пока нет</b>
              <p>Создайте первое — например, «Возврат клиенту» с этапами от приёма заявления до чека.</p>
            </div>
          )}
          {templates !== null && templates.map((t) => (
            <article key={t.id} className="ntr-tpl-card">
              <header>
                <span className="ntr-tpl-icon" aria-hidden="true"><Workflow size={16} /></span>
                <div>
                  <b>{t.name}</b>
                  {t.description && <p>{t.description}</p>}
                </div>
                <button type="button" className="nx-icon-btn" onClick={() => edit(t)} aria-label={`Изменить триггер «${t.name}»`} title="Изменить"><Pencil size={15} /></button>
                <button type="button" className="nx-icon-btn ntr-danger-btn" onClick={() => void remove(t)} aria-label={`Удалить триггер «${t.name}»`} title="Удалить"><Trash2 size={15} /></button>
              </header>
              <div className="ntr-tpl-flow" aria-label="Этапы триггера">
                {t.steps.map((step, i) => {
                  const assignee = step.assigneeId ? (step.assigneeId === me ? 'Вы' : displayName(users[step.assigneeId]) || 'Сотрудник') : '';
                  return (
                    <span key={step.id} className="ntr-tpl-step">
                      <span className="ntr-tpl-step-num">{i + 1}</span>
                      <span>{step.title}{assignee ? <small> · {assignee}</small> : null}</span>
                      {i < t.steps.length - 1 && <ArrowRight size={13} className="ntr-tpl-arrow" aria-hidden="true" />}
                    </span>
                  );
                })}
              </div>
            </article>
          ))}
        </div>
      )}
    </Sheet>
  );
}
