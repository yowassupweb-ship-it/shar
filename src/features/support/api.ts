export type SupportCategoryId = 'auth' | 'interface' | 'availability';
export type SupportStatus = 'new' | 'in_progress' | 'resolved' | 'closed';
export type SupportPriority = 'low' | 'normal' | 'high' | 'urgent';
export type SupportScope = '' | 'mine' | 'unassigned';

export interface SupportCategoryMeta {
  id: SupportCategoryId;
  label: string;
  assigneeId: string | null;
  assigneeName: string;
}

export interface SupportOption<T extends string = string> {
  id: T;
  label: string;
}

export interface SupportUser {
  id: string;
  name: string;
  position?: string;
}

export interface SupportMeta {
  ready: boolean;
  categories: SupportCategoryMeta[];
  statuses: SupportOption<SupportStatus>[];
  priorities: SupportOption<SupportPriority>[];
  problems: string[];
  users: SupportUser[];
  me: { id: string; name: string };
}

export interface SupportTicket {
  id: number;
  category: SupportCategoryId;
  categoryLabel: string;
  problem: string;
  description: string;
  touristName: string;
  touristContact: string;
  priority: SupportPriority;
  priorityLabel: string;
  status: SupportStatus;
  statusLabel: string;
  managerId: string;
  managerName: string;
  assigneeId: string | null;
  assigneeName: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface SupportCounts {
  all: number;
  new: number;
  in_progress: number;
  resolved: number;
  closed: number;
}

export interface SupportList {
  tickets: SupportTicket[];
  counts: SupportCounts;
  ready: boolean;
}

export interface SupportFilters {
  status?: SupportStatus | '';
  category?: SupportCategoryId | '';
  priority?: SupportPriority | '';
  scope?: SupportScope;
  q?: string;
}

export interface NewSupportTicket {
  category: SupportCategoryId;
  problem: string;
  priority: SupportPriority;
  touristName?: string;
  touristContact?: string;
  description?: string;
}

export type SupportTicketChange = Partial<Pick<SupportTicket,
  'status' | 'priority' | 'category' | 'problem' | 'description' | 'touristName' | 'touristContact'
>> & { take?: boolean };

export const formatTicketDate = (iso: string | null) => (iso ? new Date(iso).toLocaleString('ru-RU', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow',
}) : '');

async function call<T>(url: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method,
    cache: 'no-store',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    let detail = '';
    try {
      const data = await res.json() as { detail?: unknown };
      if (typeof data?.detail === 'string') detail = data.detail;
      else if (Array.isArray(data?.detail)) detail = String((data.detail[0] as { msg?: string } | undefined)?.msg || '');
    } catch { /* не JSON */ }
    throw new Error(detail || (res.status === 403 ? 'Нет доступа к техподдержке' : 'Не удалось — проверьте связь'));
  }
  return (await res.json()) as T;
}

export const loadSupportMeta = (signal?: AbortSignal) =>
  call<SupportMeta>('/api/support/meta', 'GET', undefined, signal);

export function listSupportTickets(filters: SupportFilters, signal?: AbortSignal) {
  const qs = new URLSearchParams();
  if (filters.status) qs.set('status', filters.status);
  if (filters.category) qs.set('category', filters.category);
  if (filters.priority) qs.set('priority', filters.priority);
  if (filters.scope) qs.set('scope', filters.scope);
  if (filters.q?.trim()) qs.set('q', filters.q.trim());
  const query = qs.toString();
  return call<SupportList>(`/api/support/tickets${query ? `?${query}` : ''}`, 'GET', undefined, signal);
}

export const createSupportTicket = (body: NewSupportTicket) =>
  call<{ ticket: SupportTicket }>('/api/support/tickets', 'POST', body);

export const updateSupportTicket = (id: number, change: SupportTicketChange) =>
  call<{ ticket: SupportTicket }>(`/api/support/tickets/${id}`, 'PATCH', change);

export const saveSupportAssignees = (assignees: Partial<Record<SupportCategoryId, string | null>>) =>
  call<SupportMeta>('/api/support/assignees', 'PUT', { assignees });
