import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { ChevronDown, Pencil, Plus, StickyNote } from 'lucide-react';
import { workspaceApi, parseTabs, type RecentNote } from '@/features/workspace';
import { links } from '@/shared/navigation/routes';
import { SearchField } from '@/shared/ui/SearchField';
import { showToast } from '@/shared/ui/Toast';
import { NodeFrame, type CommonNodeProps } from './CanvasNodes';
import type { NoteBoardNode } from './board';

export default memo(function NoteNodeView({ node, selected, actions, focus }: CommonNodeProps & { node: NoteBoardNode; focus: boolean }) {
  const navigate = useNavigate();
  const box = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [notes, setNotes] = useState<RecentNote[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [content, setContent] = useState<string | null>(null);
  const [readError, setReadError] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);
  const [title, setTitle] = useState(node.title || '');
  const [mode, setMode] = useState<'view' | 'edit' | 'create'>('view');
  const [draftTitle, setDraftTitle] = useState('');
  const [draftText, setDraftText] = useState('');
  const [busy, setBusy] = useState(false);

  useLayoutEffect(() => {
    if (open && !loading && picker.current) actions.reveal(node.id, picker.current);
  }, [actions, node.id, open, loading]);

  useEffect(() => {
    if (focus && !node.noteId) setOpen(true);
  }, [focus, node.noteId]);
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    setLoading(true);
    workspaceApi.recentNotes()
      .then((list) => { if (alive) setNotes(list); })
      .catch(() => { if (alive) setNotes([]); })
      .finally(() => { if (alive) setLoading(false); });
    const onDown = (event: PointerEvent) => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => { alive = false; document.removeEventListener('pointerdown', onDown); };
  }, [open]);

  // Текст заметки читаем из Шара, а не из сниппета, сохранённого при выборе:
  // заметку могли поправить в «Офисе» уже после того, как она попала на доску.
  useEffect(() => {
    if (!node.noteId) { setContent(null); return undefined; }
    let alive = true;
    setContent(null);
    setReadError(false);
    workspaceApi.get(node.noteId)
      .then((item) => {
        if (!alive) return;
        setContent(item.content || '');
        if (item.title) setTitle(item.title);
      })
      .catch(() => { if (alive) setReadError(true); });
    return () => { alive = false; };
  }, [node.noteId, node.updatedAt, readAttempt]);

  useEffect(() => { setTitle(node.title || ''); }, [node.noteId, node.title]);

  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return (notes ?? []).filter((note) => words.every((w) => `${note.title} ${note.snippet}`.toLowerCase().includes(w)));
  }, [notes, q]);

  const preview = useMemo(() => {
    if (content === null) return '';
    const tabs = parseTabs(content);
    const text = tabs
      .map((tab) => (tabs.length > 1 ? `${tab.title}\n${tab.content.trim()}` : tab.content.trim()))
      .filter(Boolean)
      .join('\n\n');
    return text || content.trim();
  }, [content]);

  const toRecent = (item: { id: string; title: string; snippet: string; updatedAt: string }): RecentNote => ({
    id: item.id, title: item.title || 'Без заголовка', snippet: item.snippet || '', updatedAt: item.updatedAt, seenAt: null,
  });

  const startEdit = () => {
    if (content === null) return;
    setDraftTitle(title === 'Без заголовка' ? '' : title);
    setDraftText(content ?? node.snippet ?? '');
    setOpen(false);
    setMode('edit');
  };

  const startCreate = (text = '') => {
    setDraftTitle('');
    setDraftText(text);
    setOpen(false);
    setQ('');
    setMode('create');
  };

  const cancel = () => setMode('view');

  const save = async () => {
    if (!node.noteId) return;
    setBusy(true);
    try {
      const item = await workspaceApi.patch(node.noteId, { title: draftTitle.trim(), content: draftText });
      setContent(item.content ?? draftText);
      setTitle(item.title || 'Без заголовка');
      actions.setNote(node.id, toRecent(item));
      setMode('view');
      showToast('Заметка сохранена', 'success');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не сохранилось', 'error');
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    setBusy(true);
    try {
      const item = await workspaceApi.create({ kind: 'note', title: draftTitle.trim(), content: draftText });
      setContent(item.content ?? draftText);
      setTitle(item.title || 'Без заголовка');
      actions.setNote(node.id, toRecent(item));
      setMode('view');
      showToast('Заметка создана', 'success');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не создалось', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <NodeFrame node={node} title="Заметка" icon={<StickyNote size={15} />} selected={selected} actions={actions}>
      <div className="nst-node-body nst-note-body" ref={box}>
        {mode === 'edit' || mode === 'create' ? (
          <div className="nst-note-edit">
            <span className="nst-note-edithead">{mode === 'edit' ? 'Правка заметки' : 'Новая заметка'}</span>
            <input className="nst-note-titleinput" value={draftTitle} maxLength={200} placeholder="Заголовок"
              aria-label="Заголовок заметки" onChange={(e) => setDraftTitle(e.target.value)} />
            <textarea className="nst-note-area" rows={6} value={draftText} maxLength={20000} placeholder="Текст заметки"
              aria-label="Текст заметки" onChange={(e) => setDraftText(e.target.value)} />
            <div className="nst-note-actions">
              <button type="button" className="nx-ghost" disabled={busy} onClick={cancel}>Отмена</button>
              <span className="nst-node-foot-space" />
              <button type="button" className="nx-primary" disabled={busy} onClick={() => void (mode === 'edit' ? save() : create())}>
                {mode === 'edit' ? 'Сохранить' : 'Создать'}
              </button>
            </div>
          </div>
        ) : node.noteId ? (
          <div className="nst-note-card" title="Двойной клик — редактировать"
            onDoubleClick={(e) => { if ((e.target as HTMLElement).closest('button')) return; startEdit(); }}>
            <button type="button" className="nst-note-open" onClick={() => navigate(links.office('note', node.noteId!))} title="Открыть заметку Шара">
              <b>{title || 'Заметка Шара'}</b>
            </button>
            <button type="button" className="nst-note-edit-button" aria-label="Редактировать заметку" title="Редактировать заметку"
              disabled={content === null} onClick={startEdit}><Pencil size={14} /></button>
            <button type="button" className="nst-note-switch" aria-label="Сменить заметку" onClick={() => setOpen((v) => !v)}><ChevronDown size={13} /></button>
            {readError ? (
              <div>
                {node.snippet && <div className="nst-note-text">{node.snippet}</div>}
                <button type="button" className="nst-node-link" onClick={() => setReadAttempt((attempt) => attempt + 1)}>Повторить загрузку текста</button>
              </div>
            ) : content === null ? (
              <p className="nst-note-empty">Загружаю текст…</p>
            ) : preview ? (
              <div className="nst-note-text">{preview}</div>
            ) : (
              <p className="nst-note-empty">Заметка пуста</p>
            )}
          </div>
        ) : node.text ? (
          <>
            <p className="nst-note-legacy">{node.text}</p>
            <div className="nst-note-actions">
              <button type="button" className="nx-ghost" onClick={() => startCreate(node.text)}><Plus size={12} aria-hidden="true" /> Создать заметку</button>
              <button type="button" className="nx-ghost" onClick={() => setOpen(true)}><StickyNote size={12} aria-hidden="true" /> Выбрать</button>
            </div>
          </>
        ) : (
          <div className="nst-note-start">
            <button type="button" className="nx-primary" onClick={() => startCreate()}><Plus size={13} aria-hidden="true" /> Создать заметку</button>
            <button type="button" className="nst-node-emptyline" onClick={() => setOpen(true)}>
              <StickyNote size={14} aria-hidden="true" /> Выбрать из Шара
            </button>
          </div>
        )}

        {open && mode === 'view' && (
          <div className="nst-note-picker" ref={picker}>
            <SearchField value={q} onChange={setQ} placeholder="Поиск заметки" label="Поиск по заметкам Шара" />
            <button type="button" className="nst-note-new" onPointerDown={(e) => e.stopPropagation()} onClick={() => startCreate()}>
              <Plus size={14} aria-hidden="true" /> Новая заметка
            </button>
            <div className="nst-note-list">
              {loading && !notes ? <p className="nst-hint">Загружаю заметки…</p> : null}
              {!loading && notes && !shown.length ? <p className="nst-hint">Ничего не нашлось.</p> : null}
              {shown.map((note) => (
                <button key={note.id} type="button" className="nst-note-item" onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => { actions.setNote(node.id, note); setOpen(false); setQ(''); }}>
                  <b>{note.title}</b>
                  {note.snippet && <span>{note.snippet}</span>}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </NodeFrame>
  );
});
