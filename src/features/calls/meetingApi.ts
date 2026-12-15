/** Публичные встречи-звонки: создание, вход гостя и сигнализация. */

export interface MeetingParticipant {
  id: string;
  name: string;
  userId?: string | null;
  guest: boolean;
  screenOn?: boolean;
}

export interface MeetingInfo {
  token: string;
  title: string;
  creatorName: string;
  createdAt: number;
  expiresAt: number;
  participantCount: number;
  active: boolean;
  me?: { id: string; name: string } | null;
  maxParticipants?: number;
  /** Приглашение, отправленное в чат при создании (если передан chatId). */
  invite?: { chatId: string; messageId: string } | null;
}

export interface MeetingJoin {
  meeting: MeetingInfo;
  participant: MeetingParticipant & { secret: string };
  participants: MeetingParticipant[];
  iceServers: RTCIceServer[];
  ws: string;
}

export interface MeetingSignalBody {
  to: string;
  type: 'offer' | 'answer' | 'ice' | 'screen';
  payload?: Record<string, unknown> | RTCIceCandidateInit | null;
}

export class MeetingError extends Error {
  status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.name = 'MeetingError';
    this.status = status;
  }
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, { credentials: 'include', cache: 'no-store', ...init });
  const body = await res.json().catch(() => null) as { detail?: string } | null;
  if (!res.ok) {
    throw new MeetingError(
      typeof body?.detail === 'string' ? body.detail : `Не получилось (${res.status})`,
      res.status,
    );
  }
  return body as T;
}

const json = (value: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(value),
});

/** Абсолютный адрес WebSocket из относительного пути сервера. */
export function meetingWsUrl(path: string): string {
  if (/^wss?:\/\//.test(path)) return path;
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${window.location.host}${path.startsWith('/') ? '' : '/'}${path}`;
}

/** Ссылка, которую отправляют коллегам и людям снаружи. */
export function meetingLink(token: string): string {
  return `${window.location.origin}/call/${encodeURIComponent(token)}`;
}

export const meetingApi = {
  create: (title: string, chatId?: string | null) => request<MeetingInfo & { url: string }>(
    '/api/calls/meetings',
    json({
      title,
      ...(chatId ? { chatId } : {}),
      origin: typeof window !== 'undefined' ? window.location.origin : undefined,
    }),
  ),

  invite: (token: string, chatId: string) => request<{ ok: boolean; chatId: string; messageId: string }>(
    `/api/calls/meetings/${encodeURIComponent(token)}/invite`,
    json({
      chatId,
      origin: typeof window !== 'undefined' ? window.location.origin : undefined,
    }),
  ),

  info: (token: string) => request<MeetingInfo>(`/api/public/calls/${encodeURIComponent(token)}`),

  join: (token: string, name: string) => request<MeetingJoin>(
    `/api/public/calls/${encodeURIComponent(token)}/join`,
    json({ name }),
  ),

  signal: (token: string, participantId: string, secret: string, body: MeetingSignalBody) => request<{ ok: boolean }>(
    `/api/public/calls/${encodeURIComponent(token)}/signal`,
    {
      ...json(body),
      headers: {
        'Content-Type': 'application/json',
        'x-meeting-participant': participantId,
        'x-meeting-key': secret,
      },
    },
  ),

  leave: (token: string, participantId: string, secret: string, keepalive = false) => request<{ ok: boolean }>(
    `/api/public/calls/${encodeURIComponent(token)}/leave`,
    {
      method: 'POST',
      keepalive,
      headers: {
        'x-meeting-participant': participantId,
        'x-meeting-key': secret,
      },
    },
  ).catch(() => ({ ok: false })),
};
