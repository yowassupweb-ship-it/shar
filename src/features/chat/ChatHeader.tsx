import { useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  ArrowLeft, BellOff, CheckCircle2, RotateCcw, X,
} from 'lucide-react';
import { SearchIcon } from '@/shared/ui/SearchIcon';
import { showToast } from '@/shared/ui/Toast';
import { Avatar } from '@/shared/ui/Avatar';
import { lastSeenText, plural } from '@/shared/ui/format';
import { togglePin } from './messageActions';
import {
  chatTitle, isFavorites, isGroupChat, isMuted, isNotifications, isRequestChat, loadChats, otherParticipant, previewText,
  setPanel, useChatStore, type Msg,
} from './store';
import { Spinner } from '@/shared/ui/Spinner';
import ChatSearch, { type SearchState } from './ChatSearch';

/**
 * Шапка переписки пилюлями, как панель инструментов macOS: слева —
 * «назад, аватар, имя», справа — действия. Висит над лентой без подложки,
 * лента уходит под неё. Ниже — пилюля закреплённого сообщения.
 *
 * Поиск по чату превращает шапку в поле поиска со счётчиком и стрелками.
 */

export default function ChatHeader({
  chatId, onBack, search, onSearch, pinned, onJump,
}: {
  chatId: string;
  onBack: () => void;
  search: SearchState | null;
  onSearch: (s: SearchState | null) => void;
  pinned: Msg[];
  onJump: (messageId: string) => void;
}) {
  const chat = useChatStore((s) => s.chats[chatId]);
  const me = useChatStore((s) => s.me);
  const users = useChatStore((s) => s.users);
  const typing = useChatStore((s) => s.typing[chatId]);
  const panel = useChatStore((s) => s.panel);
  const [pinIndex, setPinIndex] = useState(0);
  const [requestBusy, setRequestBusy] = useState(false);
  const searchTrigger = useRef<HTMLButtonElement>(null);

  const uid = String(me?.id ?? '');
  const title = chat ? chatTitle(chat, me, users) : 'Чат';
  const group = Boolean(chat && isGroupChat(chat));
  const other = chat && !group ? otherParticipant(chat, me, users) : undefined;
  const muted = Boolean(chat && isMuted(chat, uid));
  const typingNames = typing ? Object.values(typing) : [];
  const kind = chat && isFavorites(chat) ? 'favorites' : chat && isNotifications(chat) ? 'notifications' : undefined;
  const request = Boolean(chat && isRequestChat(chat));
  const requestMine = request && String(chat?.creatorId ?? '') === uid;
  const requestResolved = request && String(chat?.discussionStatus || '') === 'request_resolved';

  let subtitle = '';
  let live = false;
  if (typingNames.length) {
    live = true;
    subtitle = group ? `${typingNames.slice(0, 2).join(', ')} ${typingNames.length > 1 ? 'печатают' : 'печатает'}…` : 'печатает…';
  } else if (group) {
    const n = chat?.participantIds?.length || 0;
    subtitle = `${n} ${plural(n, ['участник', 'участника', 'участников'])}`;
  } else if (other) {
    subtitle = lastSeenText(other.lastSeen, other.isOnline);
    live = Boolean(other.isOnline);
  } else if (chat && isFavorites(chat)) {
    subtitle = 'Заметки для себя';
  }

  useEffect(() => { setPinIndex(0); }, [chatId, pinned.length]);

  const setRequest = async (resolved: boolean) => {
    setRequestBusy(true);
    try {
      const res = await fetch(`/api/requests/${encodeURIComponent(chatId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: uid, resolved }),
      });
      if (!res.ok) throw new Error(String(res.status));
      await loadChats();
    } catch {
      showToast('Не получилось — нет связи с сервером', 'error');
    } finally {
      setRequestBusy(false);
    }
  };

  const pin = pinned.length ? pinned[Math.min(pinIndex, pinned.length - 1)] : null;

  if (search) {
    return <ChatSearch key={chatId} chatId={chatId} title={title} search={search} onJump={onJump} onSearch={(next) => {
      onSearch(next);
      if (!next) requestAnimationFrame(() => searchTrigger.current?.focus({ preventScroll: true }));
    }} />;
  }

  // Шапка — сетка из трёх колонок, а не абсолютное позиционирование, как в
  // старом чате: там на телефоне длинное имя заезжало под кнопки. Здесь
  // середина по центру математически, имя режется многоточием и не может
  // налезть на «назад» и поиск. На десктопе «назад» нет, пилюля — слева.
  return (
    <div className="cxh">
      <div className="cxh-row">
        <button type="button" className="cxh-round cxh-back" onClick={onBack} aria-label="К списку чатов">
          <ArrowLeft size={20} aria-hidden="true" />
        </button>
        <div className="cxh-pill cxh-id">
          <button
            type="button"
            className="cxh-who"
            onClick={() => setPanel(panel === 'profile' ? null : 'profile')}
            aria-label={`Профиль: ${title}`}
            aria-expanded={panel === 'profile'}
          >
            <Avatar name={title} seed={chatId} src={chat?.avatar || other?.avatar} person={Boolean(chat && !group && !kind)} kind={kind} online={Boolean(other?.isOnline)} size={40} />
            <span className="cxh-text">
              <span className="cxh-title-line">
                <span className="cxh-title">{title}</span>
                {muted && <BellOff className="cxh-muted" size={12} aria-label="Звук выключен" />}
              </span>
              {subtitle && <span className="cxh-sub" data-live={live ? 'true' : undefined}>{subtitle}</span>}
            </span>
          </button>
        </div>
        {/* Закреп — в строке шапки, по центру между названием и поиском; тесно — уходит второй строкой (timeline.css). */}
        {pin ? (
          <div className="cxh-pin" style={{ '--pin-n': Math.min(pinned.length, 4), '--pin-i': Math.min(pinIndex, pinned.length - 1) % 4 } as CSSProperties}>
            <button
              type="button"
              className="cxh-pin-body"
              onClick={() => { onJump(String(pin.id)); if (pinned.length > 1) setPinIndex((i) => (i + 1) % pinned.length); }}
              aria-label={`Закреплённое сообщение: ${previewText(pin) || 'сообщение'}. Показать в переписке`}
            >
              <span className="cxh-pin-bar" aria-hidden="true" />
              <span className="cxh-pin-text">
                <b>{pinned.length > 1 ? `Закреплённое ${Math.min(pinIndex, pinned.length - 1) + 1} из ${pinned.length}` : 'Закреплённое сообщение'}</b>
                <span>{previewText(pin) || 'Сообщение'}</span>
              </span>
            </button>
            <button type="button" className="nx-icon-btn cxh-pin-x" onClick={() => void togglePin(chatId, String(pin.id))} aria-label="Открепить" title="Открепить">
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        ) : <span className="cxh-spacer" />}
        {requestMine && (
          <button type="button" className="cxh-pill cxh-request" disabled={requestBusy} onClick={() => void setRequest(!requestResolved)}>
            {requestBusy ? <Spinner size={15} /> : requestResolved ? <RotateCcw size={15} aria-hidden="true" /> : <CheckCircle2 size={15} aria-hidden="true" />}
            {requestResolved ? 'Возобновить заявку' : 'Закрыть заявку'}
          </button>
        )}
        <button type="button" ref={searchTrigger} className="cxh-round cxh-find" onClick={() => onSearch({ query: '' })} aria-label="Поиск в чате" title="Поиск в чате (Ctrl+F)">
          <SearchIcon size={19} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
