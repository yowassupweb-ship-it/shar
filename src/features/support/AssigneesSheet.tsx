import { useState } from 'react';
import { Select } from '@/shared/ui/Select';
import { Sheet } from '@/shared/ui/overlay';
import { showToast } from '@/shared/ui/Toast';
import { saveSupportAssignees, type SupportCategoryId, type SupportMeta } from './api';

/** Исполнители по категориям: открытые обращения категории следуют за назначением. */
export default function AssigneesSheet({ meta, onClose, onSaved }: {
  meta: SupportMeta;
  onClose: () => void;
  onSaved: (meta: SupportMeta) => void;
}) {
  const [assignees, setAssignees] = useState<Record<string, string>>(() => Object.fromEntries(
    meta.categories.map((c) => [c.id, c.assigneeId || '']),
  ));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const payload = Object.fromEntries(
        Object.entries(assignees).map(([category, userId]) => [category, userId || null]),
      ) as Partial<Record<SupportCategoryId, string | null>>;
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
      title="Исполнители по категориям"
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className="nx-ghost" onClick={onClose}>Отмена</button>
          <button type="button" className="nx-primary" disabled={busy} onClick={() => void save()}>
            {busy ? 'Сохраняем…' : 'Сохранить'}
          </button>
        </>
      )}
    >
      <div className="nx-form nsp-sheet-form">
        <p className="nx-note">
          Обращение получает исполнителя по своей категории. При смене исполнителя открытые обращения категории переназначаются автоматически.
        </p>
        {meta.categories.map((c) => (
          <div key={c.id} className="nsp-assignee-row">
            <span className="nsp-assignee-name">{c.label}</span>
            <Select
              label={`Исполнитель: ${c.label}`}
              value={assignees[c.id] || ''}
              disabled={busy}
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
        <p className="nx-note">В список попадают сотрудники с доступом к инструменту «Техподдержка»; выдать доступ можно в админке.</p>
        {error && <p className="nx-error" role="alert">{error}</p>}
      </div>
    </Sheet>
  );
}
