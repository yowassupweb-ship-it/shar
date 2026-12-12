/** Звонок в Шаре: те же фазы, что видит человек, и данные для окна. */

export type CallKind = 'voice' | 'video';

export type CallPhase = 'idle' | 'incoming' | 'outgoing' | 'connecting' | 'active' | 'ended';

export type CallConnection = 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed';

/** Качество текущего соединения по RTT и потерям пакетов. */
export type CallQuality = 'unknown' | 'good' | 'ok' | 'poor';

export interface CallPeer {
  id: string;
  name: string;
  avatar?: string;
}

/** Событие сигнализации из сокета (call_join, call_offer, ...). */
export interface CallEvent {
  type: string;
  callId?: string;
  chatId?: string;
  fromUserId?: string;
  fromUserName?: string;
  callType?: CallKind;
  isGroup?: boolean;
  payload?: Record<string, unknown> | null;
}
