import { useState, type FormEvent } from 'react';
import { Select } from '@/shared/ui/Select';
import { Sheet } from '@/shared/ui/overlay';
import {
  createSupportTicket, type SupportMeta, type SupportPriority, type SupportTicket,
} from './api';

const OTHER = '__other__';

/** Новое обращение: менеджер фиксирует звонок туриста, категория сама приводит исполнителя. */
export default function CreateTicketSheet({ meta, onClose, onCreated }: {
  meta: SupportMeta;
  onClose: () => void;
  onCreated: (ticket: SupportTicket) => void;
}) {
  const [category, setCategory] = useState('');
  const [customCategory, setCustomCategory] = useState('');
  const [problem, setProblem] = useState('');
  const [priority, setPriority] = useState<SupportPriority>('normal');
  const [touristName, setTouristName] = useState('');
  const [touristContact, setTouristContact] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const isOther = category === OTHER;
  const categoryMeta = meta.categories.find((c) => c.id === category);
  const customMatch = isOther
    ? meta.categories.find((c) => c.label.trim().toLowerCase() === customCategory.trim().toLowerCase())
    : undefined;

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    if (!category) { setError('Выберите категорию обращения'); return; }
    if (isOther && !customCategory.trim()) { setError('Укажите название своей категории'); return; }
    if (!problem.trim()) { setError('Укажите проблему — выберите из частых или напишите своими словами'); return; }
    setError(null);
    setBusy(true);
    try {
      const { ticket } = await createSupportTicket({
        category: isOther ? '' : category,
        customCategory: isOther ? customCategory.trim() : undefined,
        problem: problem.trim(),
        priority,
        touristName: touristName.trim(),
        touristContact: touristContact.trim(),
        description: description.trim(),
      });
      onCreated(ticket);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось создать обращение');
      setBusy(false);
    }
  };

  return (
    <Sheet
      title="Новое обращение"
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className="nx-ghost" onClick={onClose}>Отмена</button>
          <button type="submit" form="nsp-create-form" className="nx-primary" disabled={busy}>
            {busy ? 'Создаём…' : 'Создать и передать'}
          </button>
        </>
      )}
    >
      <form id="nsp-create-form" className="nx-form nsp-sheet-form" onSubmit={submit} noValidate>
        <label className="nx-label">
          Категория *
          <Select
            label="Категория обращения"
            value={category}
            onChange={(value) => { setCategory(value); if (value !== OTHER) setCustomCategory(''); }}
            placeholder="Выберите категорию"
            disabled={busy}
            searchLabel="Поиск категории"
            groups={[{
              options: [
                ...meta.categories.map((c) => ({ value: c.id, label: c.label })),
                { value: OTHER, label: 'Другое' },
              ],
            }]}
          />
        </label>
        {isOther && (
          <label className="nx-label">
            Своя категория *
            <span className="nx-field">
              <input
                value={customCategory}
                maxLength={80}
                placeholder="Например, Оплата или личный кабинет"
                autoComplete="off"
                autoFocus
                onChange={(e) => setCustomCategory(e.target.value)}
              />
            </span>
          </label>
        )}
        <p className="nsp-hint">
          {isOther
            ? (customMatch
              ? (customMatch.assigneeName
                ? <>Категория уже есть. Исполнитель: <b>{customMatch.assigneeName}</b></>
                : 'Такая категория уже есть, исполнитель пока не назначен — его назначает администратор.')
              : 'Новая категория появится в списке. Исполнителя для неё назначит администратор.')
            : categoryMeta
              ? (categoryMeta.assigneeName
                ? <>Исполнитель по категории: <b>{categoryMeta.assigneeName}</b></>
                : 'Исполнитель для категории не назначен — его назначает администратор.')
              : 'Исполнитель определяется категорией обращения.'}
        </p>

        <div className="nx-label">
          Проблема *
          <div className="nsp-chips" role="group" aria-label="Частые проблемы">
            {meta.problems.map((item) => (
              <button
                key={item}
                type="button"
                className="nsp-chip"
                aria-pressed={problem === item}
                disabled={busy}
                onClick={() => setProblem(item)}
              >
                {item}
              </button>
            ))}
          </div>
          <span className="nx-field">
            <input
              value={problem}
              maxLength={160}
              placeholder="Например, Не могу войти"
              autoComplete="off"
              onChange={(e) => setProblem(e.target.value)}
            />
          </span>
        </div>

        <label className="nx-label">
          Приоритет
          <Select
            label="Приоритет"
            value={priority}
            onChange={(value) => setPriority(value as SupportPriority)}
            disabled={busy}
            groups={[{ options: meta.priorities.map((p) => ({ value: p.id, label: p.label })) }]}
          />
        </label>

        <div className="nx-form-grid">
          <label className="nx-label">
            Турист
            <span className="nx-field">
              <input value={touristName} maxLength={120} placeholder="Имя" autoComplete="off"
                onChange={(e) => setTouristName(e.target.value)} />
            </span>
          </label>
          <label className="nx-label">
            Контакт
            <span className="nx-field">
              <input value={touristContact} maxLength={160} placeholder="Телефон или почта" autoComplete="off"
                onChange={(e) => setTouristContact(e.target.value)} />
            </span>
          </label>
        </div>

        <label className="nx-label">
          Сообщение специалисту
          <textarea
            rows={4}
            value={description}
            maxLength={4000}
            placeholder="Что случилось, на какой странице, что уже пробовали"
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>

        <p className="nsp-hint">
          Обращение сразу попадает в работу: вы уже слушаете туриста и пишете сюда. Исполнитель выбирается по категории; передачу меняет администратор.
        </p>
        {error && <p className="nx-error" role="alert">{error}</p>}
      </form>
    </Sheet>
  );
}
