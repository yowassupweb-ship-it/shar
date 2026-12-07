import { useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { parseLocal } from '@/features/calendar';
import { DatePicker } from '@/shared/ui/DatePicker';
import type { MenuAnchor } from '@/shared/ui/overlay';

const DATE_FORMAT = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });

/** Поле даты в стиле календаря Шара: поповер с месяцем вместо системного календаря. */
export function LeadDateField({ label, value, onChange, disabled }: {
  label: string; value: string; onChange: (value: string) => void; disabled?: boolean;
}) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  return (
    <div className="nx-label">{label}
      <button type="button" className="nx-select" aria-label={label} aria-haspopup="menu" aria-expanded={Boolean(anchor)}
        disabled={disabled} onClick={(event) => setAnchor(anchor ? null : { element: event.currentTarget })}>
        <span>{value ? DATE_FORMAT.format(parseLocal(value)) : 'Выберите день'}</span><CalendarDays size={16} aria-hidden="true" />
      </button>
      {anchor && <DatePicker anchor={anchor} value={value} onPick={(date) => { if (date) onChange(date); }} onClose={() => setAnchor(null)} />}
    </div>
  );
}
