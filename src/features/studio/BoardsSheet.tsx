import { useEffect, useRef, useState } from 'react';
import { Check, Copy, LayoutGrid, Pencil, Plus, Trash2, X } from 'lucide-react';
import { Menu, MenuItem, Sheet } from '@/shared/ui/overlay';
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
export function BoardsSheet({ boards, activeId, onOpen, onCreate, onRename, onDuplicate, onDelete, onClose }: {
  boards: StudioBoardMeta[];
  activeId: string;
  onOpen: (id: string) => void;
  onCreate: () => void;
  onRename: (id: string, title: string) => Promise<void> | void;
  onDuplicate: (id: string) => Promise<void> | void;
  onDelete: (board: StudioBoardMeta) => Promise<void> | void;
  onClose: () => void;
}) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [menu, setMenu] = useState<{ x: number; y: number; board: StudioBoardMeta } | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => { if (renaming) { input.current?.focus(); input.current?.select(); } }, [renaming]);

  const startRename = (board: StudioBoardMeta) => {
    setRenaming(board.id);
    setDraft(board.title);
  };

  const commitRename = async () => {
    const id = renaming;
    const title = draft.trim();
    setRenaming(null);
    if (!id || !title || title === boards.find((b) => b.id === id)?.title) return;
    await onRename(id, title);
  };

  return (
    <>
      <Sheet wide title="Доски" onClose={onClose}
        footer={(<>
          <span className="nst-boards-foot-hint">Каждая доска — отдельное поле для промптов, картинок и заметок</span>
          <span style={{ flex: 1 }} />
          <button type="button" className="nx-primary" onClick={onCreate}><Plus size={15} aria-hidden="true" /> Новая доска</button>
        </>)}>
        <div className="nst-boards">
          {boards.length ? (
            <div className="nst-boards-grid">
              {boards.map((board) => (
                <article key={board.id} className="nst-board-card" data-active={board.id === activeId || undefined}
                  onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setMenu({ x: e.clientX, y: e.clientY, board }); }}>
                  <button type="button" className="nst-board-open" onClick={() => onOpen(board.id)} title={`Открыть «${board.title}»`}>
                    <BoardThumb board={board} />
                    {renaming !== board.id && (
                      <>
                        <span className="nst-board-title">{board.title}</span>
                        <span className="nst-board-meta">{board.nodeCount} {board.nodeCount === 1 ? 'блок' : board.nodeCount < 5 ? 'блока' : 'блоков'} · {fmt(board.updatedAt)}</span>
                      </>
                    )}
                  </button>
                  {renaming === board.id && (
                    <form className="nst-board-rename" onSubmit={(e) => { e.preventDefault(); void commitRename(); }}>
                      <input ref={input} value={draft} maxLength={120} aria-label={`Название доски «${board.title}»`}
                        onChange={(e) => setDraft(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); setRenaming(null); } }} />
                      <button type="submit" className="nx-icon-btn" aria-label="Сохранить название"><Check size={14} /></button>
                      <button type="button" className="nx-icon-btn" aria-label="Отменить переименование" onClick={() => setRenaming(null)}><X size={14} /></button>
                    </form>
                  )}
                </article>
              ))}
            </div>
          ) : (
            <div className="nst-boards-empty">
              <LayoutGrid size={26} aria-hidden="true" />
              <b>Пока нет досок</b>
              <p>Создайте первую доску — на ней можно собрать промпты, картинки, заметки и файлы.</p>
              <button type="button" className="nx-primary" onClick={onCreate}><Plus size={15} /> Создать доску</button>
            </div>
          )}
        </div>
      </Sheet>

      {menu && (
        <Menu anchor={{ x: menu.x, y: menu.y }} onClose={() => setMenu(null)} label="Действия с доской" compact>
          <MenuItem icon={<Pencil size={15} />} onSelect={() => { setMenu(null); startRename(menu.board); }}>Переименовать</MenuItem>
          <MenuItem icon={<Copy size={15} />} onSelect={() => { setMenu(null); void onDuplicate(menu.board.id); }}>Дублировать</MenuItem>
          <MenuItem icon={<Trash2 size={15} />} tone="danger" disabled={boards.length <= 1}
            onSelect={() => { setMenu(null); void onDelete(menu.board); }}>Удалить</MenuItem>
        </Menu>
      )}
    </>
  );
}
