import { ThemeIcon } from '@/shared/ui/ThemeIcon';
import { useTheme, type Palette } from './ThemeContext';

const OPTIONS: { id: Palette; label: string }[] = [
  { id: 'light', label: 'Светлая' },
  { id: 'gray', label: 'Серая' },
  { id: 'graphite', label: 'Графитовая' },
  { id: 'black', label: 'Чёрная' },
];

/** Выбор темы: Светлая → Серая → Графитовая → Чёрная, плюс «Как в системе». */
export function ThemePicker({ label = 'Тема' }: { label?: string }) {
  const { themePref, setThemePref } = useTheme();
  return (
    <div className="nx-theme-picker" role="group" aria-label={label}>
      {OPTIONS.map((o) => (
        <button key={o.id} type="button" className="nx-theme-opt" aria-pressed={themePref === o.id} onClick={() => setThemePref(o.id)}>
          <ThemeIcon palette={o.id} size={18} />
          <span>{o.label}</span>
        </button>
      ))}
      <button type="button" className="nx-theme-opt" aria-pressed={themePref === 'system'} onClick={() => setThemePref('system')}>
        <ThemeIcon palette="system" size={18} />
        <span>Как в системе</span>
      </button>
    </div>
  );
}
