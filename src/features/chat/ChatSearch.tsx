import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import { Avatar } from '@/shared/ui/Avatar';
import { formatDay, formatTime } from '@/shared/ui/format';
import { SearchIcon } from '@/shared/ui/SearchIcon';
import { loadOlder, useChatStore, type Msg } from './store';

export type SearchState = { query: string; current?: string };
const PAGE = 30;
const shortDate = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' });

/** Начинаем рядом с совпадением, даже если нашлась середина длинного сообщения. */
function excerpt(text: string, query: string) {
  const at = text.toLowerCase().indexOf(query);
  const left = Math.max(0, at - 16);
  const space = text.indexOf(' ', left);
  const start = left > 0 && space >= 0 && space < at ? space + 1 : left;
  const end = at + query.length;
  return <>{start > 0 && '…'}{text.slice(start, at)}<mark>{text.slice(at, end)}</mark>{text.slice(end, end + 140)}{text.length > end + 140 && '…'}</>;
}

export default function ChatSearch({ chatId, title, search, onSearch, onJump }: {
  chatId: string;
  title: string;
  search: SearchState;
  onSearch: (s: SearchState | null) => void;
  onJump: (id: string) => void;
}) {
  const thread = useChatStore((s) => s.threads[chatId]);
  const users = useChatStore((s) => s.users);
  const me = useChatStore((s) => s.me);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [expanded, setExpanded] = useState(true);
  const [cursor, setCursor] = useState(0);
  const [limit, setLimit] = useState(PAGE);
  const query = search.query.trim().toLowerCase();
  const matches = useMemo(() => {
    const found: Msg[] = [];
    if (!query || !thread) return found;
    // В чате, открытом по ссылке на старое сообщение, загружено и окно истории.
    const ids = thread.history ? [...new Set([...thread.history.ids, ...thread.ids])] : thread.ids;
    for (let i = ids.length - 1; i >= 0; i--) {
      const m = thread.byId[ids[i]];
      if (!m?.isDeleted && m?.content?.toLowerCase().includes(query)) found.push(m);
    }
    if (thread.history) found.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return found;
  }, [query, thread]);

  const total = matches.length;
  const oldest = thread?.byId[thread.ids[0]]?.createdAt;
  const canLoad = thread?.hasMore && oldest && Number.isFinite(Date.parse(oldest));
  const open = expanded && !!query && (total > 0 || !!canLoad);
  const current = search.current ? matches.findIndex((m) => String(m.id) === search.current) : -1;
  const index = open ? Math.min(cursor, total - 1) : current;
  useEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  useLayoutEffect(() => {
    const box = list.current;
    const item = box?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!box || !item || item.matches(':hover')) return;
    if (item.offsetTop < box.scrollTop) box.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > box.scrollTop + box.clientHeight) {
      box.scrollTop = item.offsetTop + item.offsetHeight - box.clientHeight;
    }
  }, [open, index, query]);

  function showResults(show: boolean) {
    setExpanded(show);
    if (show) setCursor(Math.max(current, 0));
    input.current?.focus({ preventScroll: true });
  }
  function choose(i: number) {
    const match = matches[i];
    if (!match) return;
    const id = String(match.id);
    setExpanded(false);
    onSearch({ query: search.query, current: id });
    onJump(id);
    input.current?.focus({ preventScroll: true });
  }
  function step(direction: number) {
    if (total) choose(index < 0 ? (direction > 0 ? 0 : total - 1) : (index + direction + total) % total);
  }

  return (
    <div className="cxh cxh-finding" role="search" aria-label="Поиск в чате"
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setExpanded(false); }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          onSearch(null);
        }
      }}>
      <div className="cxh-pill cxh-search">
        <SearchIcon size={18} />
        <input ref={input} type="search" role="combobox" aria-label="Поиск в чате" autoComplete="off" spellCheck={false}
          placeholder={`Поиск в чате «${title}»`} value={search.query}
          aria-expanded={open && total > 0} aria-autocomplete="list" aria-controls={open && total ? listId : undefined}
          aria-activedescendant={open && index >= 0 ? `${listId}-${index}` : undefined}
          onClick={() => { if (!open) showResults(true); }}
          onChange={(e) => {
            setCursor(0);
            setLimit(PAGE);
            setExpanded(true);
            onSearch({ query: e.target.value });
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || !total) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              if (open && !e.shiftKey) choose(index);
              else step(e.shiftKey ? -1 : 1);
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              const delta = e.key === 'ArrowDown' ? 1 : -1;
              if (open) setCursor(Math.max(0, Math.min(total - 1, index + delta)));
              else step(-delta);
            }
          }}
        />
        {query && total === 0 && <span className="cxh-empty" role="status">{thread?.olderLoading ? 'Ищу…' : 'Не найдено'}</span>}
        {total > 0 && (
          <>
            <button type="button" className="cxh-count" aria-expanded={open} aria-live="polite"
              title={open ? 'Свернуть результаты' : 'Показать результаты'} onClick={() => showResults(!open)}>
              {index >= 0 ? `${index + 1} из ${total}` : total}
            </button>
            <div className="cxh-steps">
              <button type="button" className="nx-icon-btn" disabled={total === 1 && current === 0} onClick={() => step(1)}
                aria-label="Раньше" title="Раньше (Enter)"><ChevronUp size={18} /></button>
              <button type="button" className="nx-icon-btn" disabled={total === 1 && current === 0} onClick={() => step(-1)}
                aria-label="Позже" title="Позже (Shift + Enter)"><ChevronDown size={18} /></button>
            </div>
          </>
        )}
        {!query && <kbd aria-hidden="true">Esc</kbd>}
        <button type="button" className="nx-icon-btn cxh-close" onClick={() => onSearch(null)} aria-label="Закрыть поиск" title="Закрыть поиск (Esc)"><X size={18} /></button>
      </div>
      {open && (
        <div className="cxh-results" onMouseDown={(e) => e.preventDefault()}>
          {total > 0 && (
            <div ref={list} id={listId} className="cxh-hits nx-scroll-y" role="listbox" aria-label="Найденные сообщения"
              onScroll={(e) => {
                const box = e.currentTarget;
                if (limit < total && box.scrollHeight - box.scrollTop - box.clientHeight < 120) setLimit(limit + PAGE);
              }}>
              {matches.slice(0, Math.max(limit, index + 1)).map((m, i) => {
                const authorId = String(m.authorId);
                const user = users[authorId];
                const name = user?.name || user?.username || m.authorName || title;
                return (
                  <button type="button" role="option" key={m.id} tabIndex={-1} id={`${listId}-${i}`}
                    aria-selected={i === index} aria-setsize={total} aria-posinset={i + 1} className="cxh-hit"
                    onPointerMove={(e) => { if (e.pointerType === 'mouse' && i !== index) setCursor(i); }}
                    onClick={() => choose(i)}>
                    <Avatar name={name} seed={authorId} src={user?.avatar} size={32} person />
                    <span className="cxh-hit-body">
                      <span className="cxh-hit-heading">
                        <b>{String(me?.id) === authorId ? 'Вы' : name}</b>
                        <time dateTime={m.createdAt}>{formatDay(m.createdAt)} · {formatTime(m.createdAt)}</time>
                      </span>
                      <span className="cxh-excerpt">{excerpt(m.content, query)}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {canLoad && limit >= total && (
            <div className="cxh-scope">
              <span aria-live="polite">С {shortDate.format(new Date(oldest))}, {formatTime(oldest)}</span>
              <button type="button" className="cxh-older" disabled={thread.olderLoading} onClick={() => void loadOlder(chatId)}>
                {thread.olderLoading ? 'Ищу…' : 'Искать раньше'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
