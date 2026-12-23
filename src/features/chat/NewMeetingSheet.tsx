import { useMemo, useState } from 'react';
import { PhoneCall } from 'lucide-react';
import { Sheet } from '@/shared/ui/overlay';
import { Select } from '@/shared/ui/Select';
import { showToast } from '@/shared/ui/Toast';
import { meetingApi, meetingLink, MeetingError } from '@/features/calls/meetingApi';
import { openMeetingFromApp } from '@/features/calls/meetingStore';
import {
  chatTitle, isFavorites, isNotifications, isRequestChat, lastActivity, useChatStore,
} from './store';
import './NewMeetingSheet.css';

/**
 * «Групповой звонок» из «плюса» в шапке чата или списка чатов.
 *
 * Как в Телемосте: даём название, выбираем чат для приглашения — и сразу
 * попадаем в звонок. Ссылка `/call/<токен>` открывается и снаружи, без
 * входа в Шар, а в чат уходит карточка-приглашение с кнопкой «Присоединиться».
 */
export default function NewMeetingSheet({
  onClose, chatId,
}: {
  onClose: () => void;
  /** Чат, из которого открыли звонок: туда по умолчанию уйдёт приглашение. */
  chatId?: string | null;
}) {
  const chats = useChatStore((s) => s.chats);
  const me = useChatStore((s) => s.me);
  const users = useChatStore((s) => s.users);
  const activeChatId = useChatStore((s) => s.activeChatId);
  const presetChatId = chatId ?? activeChatId ?? '';
  // «Уведомления» и чаты заявок — служебные: не подставляем их ни как чат для
  // приглашения, ни как название звонка (иначе приглашение падало в уведомления).
  const presetRaw = presetChatId ? chats[presetChatId] : undefined;
  const presetChat = presetRaw && !isNotifications(presetRaw) && !isRequestChat(presetRaw) ? presetRaw : undefined;
  const [inviteChatId, setInviteChatId] = useState(presetChat ? presetChatId : '');
  const [title, setTitle] = useState(() => (presetChat ? chatTitle(presetChat, me, users) : 'Встреча'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const options = useMemo(() => Object.values(chats)
    .filter((c) => !isNotifications(c) && !isRequestChat(c))
    .sort((a, b) => (isFavorites(b) ? 1 : 0) - (isFavorites(a) ? 1 : 0) || lastActivity(b) - lastActivity(a))
    .map((c) => ({ value: c.id, label: chatTitle(c, me, users) })), [chats, me, users]);

  const groups = useMemo(() => [{
    options: [{ value: '', label: 'Не отправлять' }, ...options],
  }], [options]);
  const targetTitle = inviteChatId && chats[inviteChatId] ? chatTitle(chats[inviteChatId], me, users) : '';

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const meeting = await meetingApi.create(title.trim() || 'Встреча', inviteChatId || undefined);
      const link = meetingLink(meeting.token);
      // Ссылка нужна и для внешних гостей: копируем сразу, как только комната создана.
      try {
        const copied = navigator.clipboard?.writeText(link);
        if (copied) {
          void copied.then(
            () => showToast(targetTitle ? `Приглашение отправлено в «${targetTitle}», ссылка скопирована` : 'Ссылка на звонок скопирована', 'info'),
            () => undefined,
          );
        }
      } catch { /* буфер недоступен — ссылка всё равно есть в звонке и в чате */ }
      onClose();
      await openMeetingFromApp(meeting.token);
    } catch (err) {
      setError(err instanceof MeetingError ? err.message : 'Не удалось создать звонок');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      title="Групповой звонок"
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className="nx-ghost" onClick={onClose}>Отмена</button>
          <button type="button" className="nx-primary" disabled={busy} onClick={() => void submit()}>
            {busy ? 'Создаю' : inviteChatId ? 'Создать и пригласить' : 'Создать звонок'}
          </button>
        </>
      )}
    >
      <div className="nmc-sheet">
        <div className="nmc-icon" aria-hidden="true"><PhoneCall size={26} /></div>
        <label className="nx-label">
          <span>Название звонка</span>
          <span className="nx-field">
            <input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="Например, «Планёрка»"
              maxLength={120}
              autoFocus
              onKeyDown={(event) => { if (event.key === 'Enter') void submit(); }}
            />
          </span>
        </label>
        <div className="nx-label">
          <span>Пригласить в чат</span>
          <Select
            value={inviteChatId}
            onChange={setInviteChatId}
            groups={groups}
            label="Пригласить в чат"
            placeholder="Не отправлять"
            className="nmc-chat-select"
            searchLabel="Поиск чата"
            preferBelow
          />
        </div>
        <p className="nx-note">
          Получится ссылка вида <b>/call/…</b>: в выбранный чат уйдёт карточка-приглашение,
          а ссылку можно отправить и наружу — гость введёт имя и присоединится без аккаунта.
          До 8 участников, звонок живёт 12 часов.
        </p>
        {error && <p className="nx-error" role="alert">{error}</p>}
      </div>
    </Sheet>
  );
}
