import { useState } from 'react';
import { Sheet } from '@/shared/ui/overlay';
import { resolvePrompt, templates, type StudioTemplate } from './promptTemplates';
import './templateSheet.css';

type Values = Record<string, string>;

export default function TemplateSheet({ onPick, onClose }: { onPick: (template: StudioTemplate) => void; onClose: () => void }) {
  const [activeId, setActiveId] = useState(templates[0]?.id ?? '');
  const [drafts, setDrafts] = useState<Record<string, Values>>(() =>
    Object.fromEntries(templates.map((item) => [item.id, { ...item.values }])));
  const template = templates.find((item) => item.id === activeId) ?? templates[0];
  if (!template) return null;
  const values = drafts[template.id] ?? template.values;
  const preview = resolvePrompt(template.text, values);
  const value = (name: string) => (Object.prototype.hasOwnProperty.call(values, name) ? values[name] : '');
  const change = (name: string, next: string) =>
    setDrafts((all) => ({ ...all, [template.id]: { ...values, [name]: next } }));
  const pick = () => onPick({ ...template, values: { ...values } });
  return (
    <Sheet
      title="Шаблоны" wide onClose={onClose}
      footer={
        <div className="nst-tpl-foot">
          <p className={preview.error ? 'nst-tpl-note' : 'nst-tpl-hint'} role={preview.error ? 'status' : undefined}>
            {preview.error || `Переменных: ${preview.variables.length} · ${preview.text.length} из 4000 символов`}
          </p>
          <button type="button" className="nx-primary" onClick={pick} disabled={Boolean(preview.error)}>На доску</button>
        </div>
      }
    >
      <div className="nst-tpl">
        <nav className="nst-tpl-list" aria-label="Шаблоны">
          {templates.map((item) => (
            <button key={item.id} type="button" className="nst-tpl-item" aria-pressed={item.id === template.id}
              onClick={() => setActiveId(item.id)}>
              <b>{item.title}</b>
              <span>{item.aspect} · {resolvePrompt(item.text).variables.length} перем.</span>
            </button>
          ))}
        </nav>
        <section className="nst-tpl-detail" aria-label={template.title}>
          <p className="nst-tpl-hint">Отредактируйте поля и добавьте промпт с моделью на доску.</p>
          <textarea className="nst-tpl-preview" readOnly rows={7} value={preview.text} aria-label="Предпросмотр промпта" />
          <div className="nst-tpl-vars">
            {preview.variables.map((name) => (
              <label key={name} className="nst-tpl-field">
                <span>{name}</span>
                <input maxLength={500} value={value(name)} onChange={(event) => change(name, event.target.value)} />
              </label>
            ))}
          </div>
        </section>
      </div>
    </Sheet>
  );
}
