import { Eye, Pencil } from 'lucide-react';

/**
 * Переключатель «Просмотр ↔ Правка» — один на задачи и заметки (офисные заметки): один вид, одно поведение,
 * одна подпись. Просмотр первый, как в задачах: открыли — читаете, правка по кнопке или двойному щелчку.
 */
export type EditorMode = 'preview' | 'edit';

export function EditorModeSwitch({ mode, onChange, disabled, disabledTitle }: {
  mode: EditorMode;
  onChange: (mode: EditorMode) => void;
  disabled?: boolean;
  disabledTitle?: string;
}) {
  return (
    <div className="nx-segment" role="group" aria-label="Режим">
      <button type="button" aria-pressed={mode === 'preview'} title="Просмотр" onClick={() => onChange('preview')}>
        <Eye size={14} aria-hidden="true" /> Просмотр
      </button>
      <button type="button" aria-pressed={mode === 'edit'} disabled={disabled} title={disabled ? disabledTitle : 'Редактировать текст'} onClick={() => onChange('edit')}>
        <Pencil size={14} aria-hidden="true" /> Правка
      </button>
    </div>
  );
}
