import { useEffect, useMemo, useState } from 'react';
import { Link2, Search, UserPlus, X } from 'lucide-react';
import { showToast } from '@/shared/ui/Toast';
import type { Chat, User } from '@/shared/types/chat';
import { meetingApi, meetingLink } from './meetingApi';

/**
 * «Пригласить» в комнате встречи: ссылка для внешних гостей, копирование
 * приглашения и отправка карточки звонка в выбранный чат Шара.
 *
 * Страница встречи открывается вне каркаса приложения (и гостям без входа),
 * поэтому чаты и людей берём напрямую из API, а не из стора чатов.
 */

function chatTitleOf(c: Chat, meId: string, users: Record<string, User>): string {
  if (c.isFavoritesChat || String(c.id).startsWith('favorites_')) return 'Избранное';
  if (c.title?.trim()) return c.title.trim();
  const others = (c.participantIds || []).map(String).filter((id) => id !== meId);
  const names = others
    .map((id) => users[id]?.name?.trim() || users[id]?.username?.trim() || '')
    .filter(Boolean);
  return names.length ? names.join(', ') : 'Чат';
}

function activityOf(c: Chat): number {
  const ts = Date.parse(c.lastMessage?.createdAt || c.createdAt || '');
  return Number.isFinite(ts) ? ts : 0;
}

export default function MeetingInviteDialog({
  token, title, meId, onClose,
}: {
  token: string;
  title: string;
  meId: string | null;
  onClose: () => void;
}) {
  const link = meetingLink(token);
  const [copied, setCopied] = useState<'link' | 'text' | ''>('');
  const [chats, setChats] = useState<Chat[] | null>(null);
  const [users, setUsers] = useState<Record<string, User>>({});
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [query, setQuery] = useState('');
  const [busyId, setBusyId] = useState('');
  const [sent, setSent] = useState<Record<string, true>>({});

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    if (!meId) return undefined;
    let alive = true;
    const load = async () => {
      try {
        const [chatsRes, usersRes] = await Promise.all([
          fetch(`/api/chats?user_id=${encodeURIComponent(meId)}&include_archived=true`, { credentials: 'include', cache: 'no-store' }),
          fetch('/api/users', { credentials: 'include', cache: 'no-store' }).catch(() => null),
        ]);
        if (!chatsRes.ok) throw new Error(String(chatsRes.status));
        const rawChats = await chatsRes.json() as Chat[];
        const rawUsers = usersRes && usersRes.ok ? await usersRes.json() as User[] : [];
        if (!alive) return;
        const map: Record<string, User> = {};
        for (const user of rawUsers || []) map[String(user.id)] = user;
        setUsers(map);
        setChats(Array.isArray(rawChats) ? rawChats : []);
      } catch {
        if (!alive) return;
        setError('Не удалось загрузить чаты');
        setChats([]);
      }
    };
    void load();
    return () => { alive = false; };
  }, [meId]);

  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (chats || [])
      .filter((c) => !c.isNotificationsChat && !String(c.id).startsWith('notifications') && !/^Заявка\s+№/.test(c.title || ''))
      .map((c) => ({ id: String(c.id), title: chatTitleOf(c, meId || '', users), activity: activityOf(c) }))
      .filter((c) => !q || c.title.toLowerCase().includes(q))
      .sort((a, b) => b.activity - a.activity || a.title.localeCompare(b.title, 'ru'));
  }, [chats, users, meId, query]);

  const copy = async (kind: 'link' | 'text') => {
    setActionError('');
    const text = kind === 'link' ? link : `Приглашаю на групповой звонок «${title}»\n${link}`;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      showToast(kind === 'link' ? 'Ссылка скопирована' : 'Приглашение скопировано', 'success');
      window.setTimeout(() => setCopied(''), 1800);
    } catch {
      // На публичной странице встречи может не быть общего контейнера тостов — говорим прямо здесь.
      setActionError('Не удалось скопировать — выделите ссылку в поле выше и скопируйте вручную');
    }
  };

  const send = async (chat: { id: string; title: string }) => {
    if (busyId) return;
    setActionError('');
    setBusyId(chat.id);
    try {
      await meetingApi.invite(token, chat.id);
      setSent((prev) => ({ ...prev, [chat.id]: true }));
      showToast(`Приглашение отправлено в «${chat.title}»`, 'success');
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : 'Не удалось отправить приглашение';
      setActionError(message);
      showToast(message, 'error');
    } finally {
      setBusyId('');
    }
  };

  return (
    <div
      className="mcall-modal"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <section className="mcall-modal-card" role="dialog" aria-modal="true" aria-label="Пригласить на звонок">
        <header className="mcall-modal-head">
          <b>Пригласить на звонок</b>
          <button type="button" className="mcall-modal-x" onClick={onClose} aria-label="Закрыть">
            <X size={18} />
          </button>
        </header>

        <div className="mcall-invite-link">
          <Link2 size={15} aria-hidden="true" />
          <span>{link}</span>
        </div>
        <div className="mcall-invite-copy">
          <button type="button" className="mcall-primary" onClick={() => void copy('link')}>
            {copied === 'link' ? 'Ссылка скопирована' : 'Скопировать ссылку'}
          </button>
          <button type="button" className="mcall-ghost" onClick={() => void copy('text')}>
            {copied === 'text' ? 'Текст скопирован' : 'Скопировать приглашение'}
          </button>
        </div>
        {actionError && <p className="mcall-error mcall-invite-error" role="alert">{actionError}</p>}
        <p className="mcall-note">
          Ссылка работает и для внешних гостей: аккаунт в Шаре не нужен — человек вводит имя и попадает в звонок.
        </p>

        {meId && (
          <div className="mcall-invite-chats">
            <div className="mcall-invite-title"><UserPlus size={15} aria-hidden="true" /> Отправить приглашение в чат</div>
            <label className="mcall-invite-search">
              <Search size={14} aria-hidden="true" />
              <span className="mcall-sr">Поиск чата</span>
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Найти чат"
                autoComplete="off"
              />
            </label>
            {error && <p className="mcall-error" role="alert">{error}</p>}
            <div className="mcall-invite-list">
              {chats === null && <p className="mcall-invite-empty">Загружаем чаты…</p>}
              {chats !== null && !list.length && (
                <p className="mcall-invite-empty">{query.trim() ? 'Ничего не нашлось' : 'Нет доступных чатов'}</p>
              )}
              {list.map((chat) => {
                const wasSent = Boolean(sent[chat.id]);
                const busy = busyId === chat.id;
                return (
                  <button
                    key={chat.id}
                    type="button"
                    className="mcall-invite-chat"
                    disabled={Boolean(busyId) || wasSent}
                    onClick={() => void send(chat)}
                  >
                    <span className="mcall-invite-chat-name">{chat.title}</span>
                    <span className="mcall-invite-chat-state">
                      {wasSent ? 'Отправлено' : busy ? 'Отправляем…' : 'Отправить'}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
