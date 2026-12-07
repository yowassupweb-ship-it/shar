import type { CSSProperties } from 'react';
import { CalendarDays } from 'lucide-react';
import { parseLocal } from '@/features/calendar';
import { useChatStore } from '@/features/chat';
import { Avatar } from '@/shared/ui/Avatar';
import { Sheet } from '@/shared/ui/overlay';
import type { LeadAssignment } from './api';
import { assignmentColor, assignmentSiteLabel } from './AssignmentCalendar';

const DATE_FORMAT = new Intl.DateTimeFormat('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

/** Назначения выбранного дня: открывается по Enter и щелчку в календаре. */
export function LeadDaySheet({ day, assignments, sites, readOnly, onClose, onCreate }: {
  day: string;
  assignments: LeadAssignment[];
  sites: Record<string, { label: string; url?: string }>;
  readOnly?: boolean;
  onClose: () => void;
  onCreate: (day: string) => void;
}) {
  const users = useChatStore((state) => state.users);
  const list = assignments
    .filter((item) => item.start <= day && day <= item.end)
    .sort((a, b) => (a.startTime || '').localeCompare(b.startTime || '') || a.userName.localeCompare(b.userName, 'ru'));

  return (
    <Sheet title={DATE_FORMAT.format(parseLocal(day))} onClose={onClose}
      footer={<>
        <button type="button" className="nx-ghost" onClick={onClose}>Закрыть</button>
        {!readOnly && <button type="button" className="nx-primary" onClick={() => onCreate(day)}><CalendarDays size={16} aria-hidden="true" /> Назначить на этот день</button>}
      </>}>
      {list.length === 0 ? <p className="nld-hint">На этот день назначений нет.</p> : (
        <ul className="nled-day-list">
          {list.map((item) => (
            <li key={item.id} className="nled-side-row" style={{ '--who': assignmentColor(item.userId) } as CSSProperties}>
              <span className="nled-side-time">{item.startTime ? `${item.startTime}${item.endTime ? `–${item.endTime}` : ''}` : 'весь день'}</span>
              <span className="nled-side-main">
                <span className="nled-side-name">
                  <Avatar name={item.userName} seed={item.userId} src={users[item.userId]?.avatar} person size={22} />
                  {item.userName}
                </span>
                <span className="nled-side-meta">
                  {assignmentSiteLabel(sites, item.site)}{item.legacy ? ' · недельный график' : ''}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Sheet>
  );
}
