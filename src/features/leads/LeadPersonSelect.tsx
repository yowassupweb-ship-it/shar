import { useChatStore } from '@/features/chat';
import { Avatar } from '@/shared/ui/Avatar';
import { Select } from '@/shared/ui/Select';
import type { LeadManagement } from './api';

export function LeadPersonSelect({ people, label, value, onChange, placeholder, emptyLabel, unavailable, disabled }: {
  people: LeadManagement['managers'];
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  emptyLabel?: string;
  unavailable?: string;
  disabled?: boolean;
}) {
  const users = useChatStore((state) => state.users);
  const options = people.map(({ id, name }) => ({
    value: id, label: name, icon: <Avatar name={name} seed={id} src={users[id]?.avatar} person size={24} />,
  }));
  if (value && unavailable && !people.some(({ id }) => id === value)) {
    options.unshift({
      value, label: unavailable, icon: <Avatar name={unavailable} seed={value} src={users[value]?.avatar} person size={24} />,
    });
  }

  return <Select label={label} value={value} onChange={onChange} placeholder={placeholder}
    disabled={disabled || (!options.length && !emptyLabel)} searchLabel="Поиск сотрудника" preferBelow
    groups={[{ options: emptyLabel ? [{ value: '', label: emptyLabel }, ...options] : options }]} />;
}
