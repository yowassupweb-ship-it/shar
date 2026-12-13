import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, LayoutGrid, MoreHorizontal, Pencil, Plus, Trash2, X } from 'lucide-react';
import { Menu, MenuItem, Sheet, type MenuAnchor } from '@/shared/ui/overlay';
import { SearchField } from '@/shared/ui/SearchField';
import { Spinner } from '@/shared/ui/Spinner';
import { plural } from '@/shared/ui/format';
import type { StudioBoardMeta } from './api';

const fmt = (iso: string) => {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
};

/** Миниатюра раскладки: прямоугольники узлов, вписанные в карточку. */
function BoardThumb({ board }: { board: StudioBoardMeta }) {
  const rects = board.preview || [];
  if (!rects.length) {
    return <span className="nst-board-thumb is-empty"><LayoutGrid size={22} aria-hidden="true" /></span>;
  }
  const minX = Math.min(...rects.map((r) => r.x));
  const minY = Math.min(...rects.map((r) => r.y));
  const maxX = Math.max(...rects.map((r) => r.x + r.w));
  const maxY = Math.max(...rects.map((r) => r.y + r.h));
  const pad = Math.max(60, (maxX - minX) * 0.05);
  return (
    <span className="nst-board-thumb">
      <svg viewBox={`${minX - pad} ${minY - pad} ${maxX - minX + pad * 2} ${maxY - minY + pad * 2}`}
        preserveAspectRatio="xMidYMid meet" aria-hidden="true">
        {rects.map((r, i) => (
          <rect key={i} x={r.x} y={r.y} width={r.w} height={r.h} rx={20} className={`nst-board-thumb-node nst-board-thumb-${r.k}`} />
        ))}
      </svg>
    </span>
  );
}

/**
 * Список досок — как файлы в Фигме: карточка с миниатюрой, названием и
 * временем правки. Отсюда открывают, создают, переименовывают, дублируют и
 * удаляют доски; сама доска при этом не теряется.
 */
export function BoardsSheet({ boards, activeId, error, onRetry, onOpen, onCreate, onRename, onDuplicate, onDelete, onClose }: {
  boards: StudioBoardMeta[];
  activeId: string;
  error: string;
  onRetry: () => void;
  onOpen: (id: string) => void;
  onCreate: () => Promise<boolean>;
  onRename: (id: string, title: string) => Promise<boolean>;
  onDuplicate: (id: string) => Promise<boolean>;
  onDelete: (board: StudioBoardMeta) => Promise<boolean>;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<{ anchor: MenuAnchor; board: StudioBoardMeta } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const local = boards.some((board) => board.id === 'local');
  const results = useMemo(() => {
    const normalize = (text: string) => text.toLowerCase().replaceAll('ё', 'е');
    const words = normalize(query.trim()).split(/\s+/).filter(Boolean);
    return boards.filter((board) => words.every((word) => normalize(board.title).includes(word)));
  }, [boards, query]);

  useEffect(() => { if (renaming) { input.current?.focus(); input.current?.select(); } }, [renaming]);

  async function runAction(action: () => Promise<boolean>) {
    if (busy) return false;
    setBusy(true);
    try { return await action(); } finally { setBusy(false); }
  }

  function startRename(board: StudioBoardMeta) {
    setRenaming(board.id);
    setDraft(board.title);
  }

  async function commitRename() {
    const id = renaming;
    const title = draft.trim();
    if (!id || !title) return;
    if (title === boards.find((board) => board.id === id)?.title || await runAction(() => onRename(id, title))) setRenaming(null);
  }

  return (
    <>
      <Sheet wide title="Доски" onClose={onClose} busy={busy}
        footer={local ? <span className="nst-boards-foot-hint">Эта доска хранится на устройстве</span> : (
          <button type="button" className="nx-primary nst-board-create" disabled={busy} onClick={() => void runAction(onCreate)}>
            {busy ? <Spinner size={15} /> : <Plus size={15} aria-hidden="true" />} Новая доска
          </button>
        )}>
        <div className="nst-boards">
          {boards.length > 1 && <SearchField value={query} onChange={(value) => { setQuery(value); setRenaming(null); }}
            label="Поиск по доскам" placeholder="Название доски" />}
          {error && <div className="nst-boards-error" role="status"><span>Не удалось обновить список досок</span><button type="button" className="nx-ghost" onClick={onRetry}>Повторить</button></div>}
          {results.length ? (
            <div className="nst-boards-grid">
              {results.map((board) => (
                <article key={board.id} className="nst-board-card" data-active={board.id === activeId || undefined}
                  onContextMenu={(event) => {
                    if (board.id === 'local' || busy) return;
                    event.preventDefault();
                    setMenu({ anchor: { x: event.clientX, y: event.clientY }, board });
                  }}>
                  <button type="button" className="nst-board-open" onClick={() => onOpen(board.id)}
                    aria-current={board.id === activeId ? 'true' : undefined} aria-label={`Открыть «${board.title}»`} disabled={busy}>
                    <BoardThumb board={board} />
                    {renaming !== board.id && <>
                      <span className="nst-board-title">{board.title}</span>
                      <span className="nst-board-meta">
                        {board.id === 'local' ? 'На устройстве' : `${board.nodeCount} ${plural(board.nodeCount, ['блок', 'блока', 'блоков'])}${fmt(board.updatedAt) ? ` · ${fmt(board.updatedAt)}` : ''}`}
                      </span>
                    </>}
                  </button>
                  {renaming === board.id ? (
                    <form className="nst-board-rename" onSubmit={(event) => { event.preventDefault(); void commitRename(); }}>
                      <input ref={input} value={draft} maxLength={120} aria-label={`Название доски «${board.title}»`}
                        onChange={(event) => setDraft(event.target.value)} readOnly={busy}
                        onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!busy) setRenaming(null); } }} />
                      <button type="submit" className="nx-icon-btn" aria-label="Сохранить название" disabled={busy || !draft.trim()}><Check size={14} /></button>
                      <button type="button" className="nx-icon-btn" aria-label="Отменить переименование" disabled={busy} onClick={() => setRenaming(null)}><X size={14} /></button>
                    </form>
                  ) : board.id !== 'local' && (
                    <button type="button" className="nx-icon-btn nst-board-more" aria-label={`Действия с доской «${board.title}»`}
                      aria-haspopup="menu" aria-expanded={menu?.board.id === board.id} disabled={busy}
                      onClick={(event) => setMenu({ anchor: { element: event.currentTarget, align: 'end' }, board })}>
                      <MoreHorizontal size={17} aria-hidden="true" />
                    </button>
                  )}
                </article>
              ))}
            </div>
          ) : (
            <div className="nst-boards-empty" role="status">
              <LayoutGrid size={24} aria-hidden="true" />
              <b>{query.trim() ? 'Доски не найдены' : 'Пока нет досок'}</b>
            </div>
          )}
        </div>
      </Sheet>

      {menu && (
        <Menu anchor={menu.anchor} onClose={() => setMenu(null)} label="Действия с доской" compact>
          <MenuItem icon={<Pencil size={15} />} onSelect={() => { setMenu(null); startRename(menu.board); }}>Переименовать</MenuItem>
          <MenuItem icon={<Copy size={15} />} onSelect={() => { setMenu(null); void runAction(() => onDuplicate(menu.board.id)); }}>Дублировать</MenuItem>
          <MenuItem icon={<Trash2 size={15} />} tone="danger" disabled={boards.length <= 1}
            onSelect={() => { setMenu(null); void runAction(() => onDelete(menu.board)); }}>Удалить</MenuItem>
        </Menu>
      )}
    </>
  );
}
