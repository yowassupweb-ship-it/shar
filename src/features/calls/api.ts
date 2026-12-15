import type { CallKind } from './types';

/** Тонкий клиент звонков: сигнализация, ICE и запись итога в чат. */
async function request<T>(url: string, init: RequestInit = {}, timeoutMs = 12000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { credentials: 'include', cache: 'no-store', ...init, signal: controller.signal });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(typeof body?.detail === 'string' ? body.detail : `HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export interface IceConfig {
  iceServers: RTCIceServer[];
  policy?: RTCIceTransportPolicy;
  turn?: boolean;
  ephemeral?: boolean;
  ttl?: number;
}

export interface SignalBody {
  type: 'join' | 'leave' | 'offer' | 'answer' | 'ice-candidate' | 'participant_joined' | 'participant_left';
  callId: string;
  chatId: string;
  toUserIds?: string[];
  callType?: CallKind;
  isGroup?: boolean;
  mode?: 'ring' | 'room';
  payload?: Record<string, unknown>;
}

export interface JoinResult {
  ok: boolean;
  callId: string;
  participantIds: string[];
  mode?: 'ring' | 'room';
}

export interface IncomingRing {
  ringing: boolean;
  callId?: string;
  chatId?: string;
  callType?: CallKind;
  isGroup?: boolean;
  fromUserId?: string;
  fromUserName?: string;
}

export const callsApi = {
  ice: () => request<IceConfig>('/api/calls/ice', {}, 8000),
  incoming: () => request<IncomingRing>('/api/calls/incoming', {}, 8000),
  signal: (body: SignalBody) => request<JoinResult>('/api/calls/signal', json(body), 10000),
  log: (body: { callId: string; chatId: string; authorId: string; callType: CallKind; duration: number; remoteUserId?: string }) =>
    request<{ ok: boolean }>('/api/calls/log', json(body), 8000),
};
