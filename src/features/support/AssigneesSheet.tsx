import { useState, type FormEvent } from 'react';
import { Select } from '@/shared/ui/Select';
import { Sheet } from '@/shared/ui/overlay';
import { showToast } from '@/shared/ui/Toast';
import { addSupportCategory, saveSupportAssignees, type SupportCategoryMeta, type SupportMeta } from './api';

/** Категории и исполнители (только администратор): новые категории и передача обращений по категории. */
export default function AssigneesSheet({ meta, onClose, onSaved, onMeta }: {
  meta: SupportMeta;
  onClose: () => void;
  onSaved: (meta: SupportMeta) => void;
  onMeta: (meta: SupportMeta) => void;
}) {
  const [categories, setCategories] = useState<SupportCategoryMeta[]>(meta.categories);
  const [assignees, setAssignees] = useState<Record<string, string>>(() => Object.fromEntries(
    meta.categories.map((c) => [c.id, c.assigneeId || '']),
  ));
  const [newLabel, setNewLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const addCategory = async (e?: FormEvent) => {
    e?.preventDefault();
    const label = newLabel.trim();
    if (adding || busy) return;
    if (!label) { setError('Укажите название категории'); return; }
    if (categories.some((c) => c.label.trim().toLowerCase() === label.toLowerCase())) {
      setError('Такая категория уже есть');
      return;
    }
    setError(null);
    setAdding(true);
    try {
      const saved = await addSupportCategory(label);
      setCategories(saved.categories);
      setAssignees((prev) => {
        const next = { ...prev };
        for (const c of saved.categories) if (!(c.id in next)) next[c.id] = c.assigneeId || '';
        return next;
      });
      setNewLabel('');
      onMeta(saved);
      showToast('Категория добавлена', 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось добавить категорию');
    } finally {
      setAdding(false);
    }
  };

  const save = async () => {
    if (busy || adding) return;
    setBusy(true);
    setError(null);
    try {
      const payload: Record<string, string | null> = {};
      for (const c of categories) payload[c.id] = assignees[c.id] || null;
      const saved = await saveSupportAssignees(payload);
      showToast('Исполнители сохранены', 'success');
      onSaved(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не сохранилось');
      setBusy(false);
    }
  };

  return (
    <Sheet
      title="Категории и исполнители"
      onClose={onClose}
      busy={busy || adding}
      footer={(
        <>
          <button type="button" className="nx-ghost" onClick={onClose}>Отмена</button>
          <button type="button" className="nx-primary" disabled={busy || adding} onClick={() => void save()}>
            {busy ? 'Сохраняем…' : 'Сохранить'}
          </button>
        </>
      )}
    >
      <div className="nx-form nsp-sheet-form">
        <p className="nx-note">
          Менять категории и исполнителей может только администратор. Обращение получает исполнителя по своей категории; при смене исполнителя открытые обращения категории переназначаются автоматически.
        </p>

        <form className="nsp-add-category" onSubmit={(e) => void addCategory(e)} noValidate>
          <span className="nx-field">
            <input
              value={newLabel}
              maxLength={80}
              placeholder="Новая категория"
              autoComplete="off"
              disabled={busy || adding}
              onChange={(e) => setNewLabel(e.target.value)}
            />
          </span>
          <button type="submit" className="nx-ghost" disabled={busy || adding || !newLabel.trim()}>
            {adding ? 'Добавляем…' : 'Добавить'}
          </button>
        </form>

        {categories.map((c) => (
          <div key={c.id} className="nsp-assignee-row">
            <span className="nsp-assignee-head">
              <span className="nsp-assignee-name">{c.label}</span>
              {!c.builtin && <span className="nsp-assignee-kind">своя</span>}
            </span>
            <Select
              label={`Исполнитель: ${c.label}`}
              value={assignees[c.id] || ''}
              disabled={busy || adding}
              searchLabel="Поиск сотрудника"
              preferBelow
              onChange={(value) => setAssignees((prev) => ({ ...prev, [c.id]: value }))}
              groups={[{
                options: [
                  { value: '', label: 'Не назначен' },
                  ...meta.users.map((u) => ({ value: u.id, label: u.position ? `${u.name} · ${u.position}` : u.name })),
                ],
              }]}
            />
          </div>
        ))}
        {!meta.users.length && <p className="nx-note">Нет сотрудников с доступом к техподдержке.</p>}
        <p className="nx-note">В список исполнителей попадают сотрудники с доступом к инструменту «Техподдержка»; выдать доступ можно в админке.</p>
        {error && <p className="nx-error" role="alert">{error}</p>}
      </div>
    </Sheet>
  );
}
