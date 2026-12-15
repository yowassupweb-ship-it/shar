export type SupportCategoryId = 'auth' | 'interface' | 'availability';
export type SupportStatus = 'in_progress' | 'resolved' | 'closed';
export type SupportPriority = 'low' | 'normal' | 'high' | 'urgent';
export type SupportScope = '' | 'mine' | 'unassigned';

export interface SupportCategoryMeta {
  id: string;
  label: string;
  builtin: boolean;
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
  canManage: boolean;
  categories: SupportCategoryMeta[];
  statuses: SupportOption<SupportStatus>[];
  priorities: SupportOption<SupportPriority>[];
  problems: string[];
  users: SupportUser[];
  me: { id: string; name: string };
}

export interface SupportTicket {
  id: number;
  category: string;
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
  in_progress: number;
  resolved: number;
  closed: number;
}

export interface SupportList {
  tickets: SupportTicket[];
  counts: SupportCounts;
  ready: boolean;
}

export interface SupportAttachment {
  url: string;
  name: string;
  mime: string;
  size: number;
  type: 'image' | 'file';
  width?: number;
  height?: number;
}

export interface SupportMessage {
  id: number;
  ticketId: number;
  authorId: string;
  authorName: string;
  text: string;
  attachments: SupportAttachment[];
  createdAt: string;
}

export interface SupportTicketDetail {
  ticket: SupportTicket;
  messages: SupportMessage[];
}

export interface SupportFilters {
  /** Весь список, включая архив, — для мгновенной фильтрации на клиенте. */
  all?: boolean;
  status?: SupportStatus | '';
  category?: string;
  priority?: SupportPriority | '';
  scope?: SupportScope;
  q?: string;
}

export interface NewSupportTicket {
  category?: string;
  customCategory?: string;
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
  if (filters.all) qs.set('status', 'all');
  else if (filters.status) qs.set('status', filters.status);
  if (filters.category) qs.set('category', filters.category);
  if (filters.priority) qs.set('priority', filters.priority);
  if (filters.scope) qs.set('scope', filters.scope);
  if (filters.q?.trim()) qs.set('q', filters.q.trim());
  const query = qs.toString();
  return call<SupportList>(`/api/support/tickets${query ? `?${query}` : ''}`, 'GET', undefined, signal);
}

export const createSupportTicket = (body: NewSupportTicket) =>
  call<{ ticket: SupportTicket }>('/api/support/tickets', 'POST', body);

export const getSupportTicket = (id: number, signal?: AbortSignal) =>
  call<SupportTicketDetail>(`/api/support/tickets/${id}`, 'GET', undefined, signal);

export const sendSupportMessage = (id: number, text: string, attachments: SupportAttachment[] = []) =>
  call<{ message: SupportMessage }>(`/api/support/tickets/${id}/messages`, 'POST', {
    text,
    ...(attachments.length ? { attachments } : {}),
  });

export async function uploadSupportFile(file: File, onProgress?: (pct: number) => void): Promise<SupportAttachment> {
  const { uploadFileWithProgress } = await import('@/shared/api/uploadFile');
  const res = await uploadFileWithProgress(file, (pct) => onProgress?.(pct));
  const isImage = file.type.startsWith('image/')
    || /\.(png|jpe?g|gif|webp|bmp|svg|heic|heif)$/i.test(file.name);
  return {
    url: res.url,
    name: res.filename || file.name || 'файл',
    mime: file.type || '',
    size: typeof res.size === 'number' ? res.size : (file.size || 0),
    type: isImage ? 'image' : 'file',
  };
}

export const discardSupportUploads = (urls: string[]) =>
  call<{ deleted: number }>('/api/uploads/discard', 'POST', { urls });

export const updateSupportTicket = (id: number, change: SupportTicketChange) =>
  call<{ ticket: SupportTicket }>(`/api/support/tickets/${id}`, 'PATCH', change);

export const saveSupportAssignees = (assignees: Record<string, string | null>) =>
  call<SupportMeta>('/api/support/assignees', 'PUT', { assignees });

export const addSupportCategory = (label: string) =>
  call<SupportMeta>('/api/support/categories', 'POST', { label });
