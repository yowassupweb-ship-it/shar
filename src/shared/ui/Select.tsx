import { useState, type ReactNode } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { Menu, MenuItem, type MenuAnchor } from './overlay';

export interface SelectOption { value: string; label: string; icon?: ReactNode; /** Вложенный пункт (подотдел) — со сдвигом. */ indent?: boolean; disabled?: boolean }
export interface SelectGroup { label?: string; options: SelectOption[] }

/**
 * Выпадающий список в стиле Шара вместо системного <select>: то же стеклянное меню, что и везде, галочка у выбранного,
 * заголовки групп, управление с клавиатуры (↑ ↓ Enter Esc). Список не уже своей кнопки.
 * `placeholder` показывается, пока значение не выбрано (пустая строка).
 */
export function Select({ value, onChange, groups, label, placeholder, leadingIcon, className, disabled, searchLabel, preferBelow, compactMenu, keepFocus, onOpenChange }: {
  value: string;
  onChange: (value: string) => void;
  groups: SelectGroup[];
  /** Название поля для скринридера и для меню. */
  label: string;
  placeholder?: string;
  leadingIcon?: ReactNode;
  className?: string;
  disabled?: boolean;
  searchLabel?: string;
  preferBelow?: boolean;
  /** Короткий список — ширина по подписи самого длинного пункта. */
  compactMenu?: boolean;
  /** Не забирать фокус у поля ввода при открытии/закрытии (мобильное Ядро: клавиатура остаётся открытой). */
  keepFocus?: boolean;
  /** Открылось/закрылось меню — родителю нужно не схлопывать поле, пока меню открыто. */
  onOpenChange?: (open: boolean) => void;
}) {
  const [anchor, setAnchor] = useState<(MenuAnchor & { element: HTMLElement }) | null>(null);
  const [query, setQuery] = useState('');
  const current = groups.flatMap((g) => g.options).find((o) => o.value === value);
  const normalize = (text: string) => text.toLocaleLowerCase('ru').replaceAll('ё', 'е');
  const terms = normalize(query.trim()).split(/\s+/).filter(Boolean);
  const shown = terms.length ? groups.map((group) => ({ ...group, options: group.options.filter((option) =>
    terms.every((term) => normalize(option.label).includes(term)),
  ) })).filter((group) => group.options.length) : groups;

  function close() {
    if (!keepFocus) anchor?.element.focus({ preventScroll: true });
    onOpenChange?.(false);
    setAnchor(null);
    setQuery('');
  }

  return (
    <>
      <button
        type="button"
        className={`nx-select${className ? ` ${className}` : ''}`}
        data-empty={current ? undefined : 'true'}
        aria-label={label}
        aria-description={current?.label}
        aria-haspopup={searchLabel ? 'dialog' : 'menu'}
        aria-expanded={Boolean(anchor)}
        disabled={disabled}
        onMouseDown={(e) => { if (keepFocus) e.preventDefault(); }}
        onClick={(e) => {
          if (anchor) close();
          else {
            onOpenChange?.(true);
            setAnchor({ element: e.currentTarget, align: 'start', compactBelow: preferBelow });
          }
        }}
      >
        <span className="nx-select-display">{leadingIcon ?? current?.icon}<span className="nx-select-value">{current?.label ?? placeholder ?? ''}</span></span>
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      {anchor && (
        // Меню не уже 220 px, даже если кнопка-триггер узкая: иначе «Тщательно», «Без ограничений» и длинные модели
        // обрезаются справа. Шире триггера — можно, уже общего минимума меню — нет.
        <Menu anchor={anchor} label={label} onClose={close} compact={compactMenu} minWidth={Math.max(compactMenu ? 0 : 220, anchor.element.getBoundingClientRect().width)}
          search={searchLabel ? { label: searchLabel, value: query, onChange: setQuery } : undefined}>
          {!shown.length && <div className="nx-menu-label" role="status">Ничего не найдено</div>}
          {shown.map((group, i) => (
            <div key={group.label ?? i} role="group" aria-label={group.label}>
              {group.label && <div className="nx-menu-label" role="presentation">{group.label}</div>}
              {group.options.map((o) => (
                <MenuItem
                  key={o.value}
                  checked={o.value === value}
                  disabled={o.disabled}
                  icon={o.icon || (o.value === value ? <Check size={15} aria-hidden="true" /> : <span className="nx-menu-blank" aria-hidden="true" />)}
                  onSelect={() => { close(); if (o.value !== value) onChange(o.value); }}
                >
                  <span className="nx-select-option" style={o.indent ? { paddingLeft: 12 } : undefined}>
                    {o.label}{o.icon && o.value === value && <Check size={15} aria-hidden="true" />}
                  </span>
                </MenuItem>
              ))}
            </div>
          ))}
        </Menu>
      )}
    </>
  );
}
