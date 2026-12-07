export type LeadStatus = 'new' | 'work' | 'done';
export type DistributionMode = 'manual' | 'queue' | 'duty';
export type LeadScope = '' | 'mine' | 'unassigned' | 'repeat';
export type LeadSource = { label: string; url: string; enabled: boolean };

export interface LeadFields {
  name?: string; phone?: string; email?: string; comment?: string; date?: string; count?: string; where?: string;
  question?: string; contact?: string; organization?: string; tour?: string; text?: string;
}

interface Assignment {
  assigneeId?: string | null;
  assigneeName?: string | null;
  dutyId?: string | null;
  assignmentMode?: DistributionMode | null;
  manualAssignment?: boolean;
}

export interface Lead extends Assignment {
  id: string;
  kind: 'callback' | 'question' | 'custom' | 'review';
  site: string;
  kindLabel: string;
  siteLabel: string;
  fields: LeadFields;
  tour: { id: string; title: string } | null;
  tours: string | null;
  page: string;
  pageName: string | null;
  createdAt: string;
  status: LeadStatus;
  chatId: string | null;
  messageId: string | null;
  previousLeadId?: string | null;
}

export interface LeadCardData extends Assignment {
  kind: 'lead';
  leadId: string;
  type: string;
  site: string;
  title: string;
  phone?: string | null;
  email?: string | null;
  rows: [string, string][];
  links: { label: string; url: string }[];
  status: LeadStatus;
}

export interface LeadSettings {
  routes: Record<string, string | null>;
  chats: Record<string, { id: string; title?: string } | null>;
  sources: Record<string, LeadSource>;
  lastReceived: Record<string, string | null>;
  canManage: boolean;
}

export interface LeadManagement extends LeadSettings {
  rules: Record<string, SourceRule>;
  managers: { id: string; name: string }[];
  revision: number;
  currentWeek: string;
  currentDay: string;
  overview: Record<string, { waiting: number; unassigned: number }>;
  absences: DutyAbsence[];
}

export interface DutyAbsence {
  id: string;
  userId: string;
  substituteId: string | null;
  kind: 'vacation' | 'sick';
  start: string;
  end: string;
}

export interface SourceRule {
  mode: DistributionMode;
  queue: string[];
  duty: Record<string, string>;
  nextId?: string | null;
  currentDutyId?: string | null;
}

export type LeadRules = Pick<LeadManagement, 'rules' | 'routes' | 'sources' | 'revision' | 'absences'>;
export type LeadChange = { take?: boolean; status?: LeadStatus; assigneeId?: string | null };
export const LEADS_PAGE_SIZE = 25;
export const STATUS_LABEL: Record<LeadStatus, string> = { new: 'Новая', work: 'В работе', done: 'Закрыта' };

export const formatLeadDate = (iso: string) => new Date(iso).toLocaleString('ru-RU', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow',
});

export function canActOnLead(lead: Assignment, userId?: string, canManage?: boolean) {
  return canManage || !lead.assigneeId || (!lead.manualAssignment && (!lead.assignmentMode || lead.assignmentMode === 'manual')) ||
    lead.assigneeId === userId || lead.dutyId === userId;
}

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
    try { detail = String((await res.json())?.detail || ''); } catch { /* не JSON */ }
    throw new Error(detail || 'Не удалось — проверьте связь');
  }
  return (await res.json()) as T;
}

export function listLeads(filter: { status?: LeadStatus | ''; site?: string; q?: string; scope?: LeadScope; offset?: number }, signal?: AbortSignal) {
  const qs = new URLSearchParams({ limit: String(LEADS_PAGE_SIZE), offset: String(filter.offset || 0) });
  if (filter.status) qs.set('status', filter.status);
  if (filter.site) qs.set('site', filter.site);
  if (filter.q?.trim()) qs.set('q', filter.q.trim());
  if (filter.scope) qs.set('scope', filter.scope);
  return call<{ leads: Lead[]; counts: Record<LeadStatus, number>; hasMore: boolean }>(`/api/leads?${qs}`, 'GET', undefined, signal);
}

export const changeLead = (id: string, change: LeadChange) =>
  call<{ lead: Lead }>(`/api/leads/${encodeURIComponent(id)}`, 'PATCH', change);
export const getLead = (id: string, signal?: AbortSignal) =>
  call<{ lead: Lead }>(`/api/leads/${encodeURIComponent(id)}`, 'GET', undefined, signal);
export const loadLeadSettings = (signal?: AbortSignal) =>
  call<LeadSettings | LeadManagement>('/api/leads/settings', 'GET', undefined, signal);
export const saveLeadSettings = (rules: LeadRules) => call<LeadManagement>('/api/leads/settings', 'PUT', rules);

// ── Календарь назначений ─────────────────────────────────────────────────────

export type AssignmentKind = 'duty' | 'lead';

/** Назначение: человек отвечает за заявки сайта в дни [start..end], время — по желанию. */
export interface LeadAssignment {
  id: string;
  site: string;
  userId: string;
  userName: string;
  /** «2026-12-07» */
  start: string;
  end: string;
  /** «09:00» или null, если назначено на день без времени. */
  startTime: string | null;
  endTime: string | null;
  kind: AssignmentKind;
  leadId: string | null;
  createdBy: string | null;
  /** Старый недельный график дежурств — только чтение, в таблицу назначений не переехал. */
  legacy: boolean;
}

export interface AssignmentRange { from: string; to: string; site?: string }

export const listLeadAssignments = (range: AssignmentRange, signal?: AbortSignal) => {
  const qs = new URLSearchParams({ from: range.from, to: range.to });
  if (range.site) qs.set('site', range.site);
  return call<{ assignments: LeadAssignment[]; revision: number }>(`/api/leads/assignments?${qs}`, 'GET', undefined, signal);
};

export interface AssignmentDraft {
  site: string;
  userIds: string[];
  /** «2026-12-07»; end можно не передавать — назначим на один день. */
  start: string;
  end?: string;
  startTime?: string | null;
  endTime?: string | null;
  kind?: AssignmentKind;
  leadId?: string | null;
}

export const createLeadAssignments = (draft: AssignmentDraft) =>
  call<{ assignments: LeadAssignment[]; revision: number }>('/api/leads/assignments', 'POST', draft);

export const cancelLeadAssignments = (range: AssignmentRange & { userId: string }) => {
  const qs = new URLSearchParams({ userId: range.userId, from: range.from, to: range.to });
  if (range.site) qs.set('site', range.site);
  return call<{ removed: number; trimmed: number; legacyRemoved: number; total: number; revision: number }>(
    `/api/leads/assignments?${qs}`, 'DELETE',
  );
};
