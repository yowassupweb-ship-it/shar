import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  AlertCircle, BookmarkPlus, ChevronLeft, ImagePlus, Images, LayoutGrid, Pencil, Sparkles, Star, ThumbsDown, ThumbsUp, Trash2, Wand2,
} from 'lucide-react';
import type { CoreMessage } from '@/features/core/api';
import { paths } from '@/shared/navigation/routes';
import { realtime } from '@/shared/realtime/realtime';
import { askConfirm, Sheet } from '@/shared/ui/overlay';
import { SearchField } from '@/shared/ui/SearchField';
import { Spinner } from '@/shared/ui/Spinner';
import { showToast } from '@/shared/ui/Toast';
import {
  studioApi, type StudioBoardMeta, type StudioImage, type StudioInsights, type StudioMark, type StudioRef, type StudioRunAgent, type StudioRunBlock, type StudioState,
} from './api';
import { StudioCanvas, type RunInput } from './Canvas';
import { BoardsSheet } from './BoardsSheet';
import { ImageSheet } from './ImageSheet';
import { MarksSheet } from './MarksSheet';
import './studio.css';

/**
 * Студия — доска генераций, а не форма. Промпт-узел соединяется с моделью,
 * модель отдаёт результат и остаётся на доске блоком: с настройками, ходом
 * агента, метками правок и связями с другими блоками. Кнопки «Галерея» и
 * «Референсы» — соседние разделы, а вся история запусков живёт на доске и в
 * панели «История».
 */

type Tab = 'create' | 'gallery' | 'refs';
const TABS: Array<{ id: Tab; label: string }> = [{ id: 'create', label: 'Доска' }, { id: 'gallery', label: 'Галерея' }, { id: 'refs', label: 'Референсы' }];
const MAX_REF_IMAGES = 6;

const agentView = (message: CoreMessage): StudioRunAgent => {
  const p = message.props || {};
  return {
    id: message.id, body: message.body, status: message.status,
    reasoning: p.reasoning || [], steps: p.steps || [], work: p.work, phase: p.phase || '',
    failed: Boolean(p.failed), model: p.model || '', effort: p.effort || '',
  };
};

export default function StudioScreen() {
  const navigate = useNavigate();
  const [tab, setTab] = useState<Tab>('create');
  const [state, setState] = useState<StudioState | null>(null);
  const [runs, setRuns] = useState<StudioRunBlock[]>([]);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [marksFor, setMarksFor] = useState<StudioImage | null>(null);
  const [refineSeed, setRefineSeed] = useState<{ image: StudioImage; nonce: number } | null>(null);
  const [boards, setBoards] = useState<StudioBoardMeta[]>([]);
  const [activeBoardId, setActiveBoardId] = useState('');
  const [primaryId, setPrimaryId] = useState('');
  const [boardsOpen, setBoardsOpen] = useState(false);

  const load = useCallback(() => {
    studioApi.load()
      .then((s) => { setState(s); setRuns(s.runs || []); setError(''); })
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const loadBoards = useCallback(async () => {
    try {
      const got = await studioApi.boards();
      if (!got.stored || !got.boards.length) {
        const local: StudioBoardMeta = { id: 'local', title: 'Моя доска', createdAt: '', updatedAt: new Date().toISOString(), nodeCount: 0, preview: [] };
        setBoards([local]);
        setPrimaryId('local');
        setActiveBoardId((cur) => (cur && cur !== '' ? cur : 'local'));
        return;
      }
      setBoards(got.boards);
      setPrimaryId(got.primaryId || got.boards[0].id);
      setActiveBoardId((cur) => (got.boards.some((b) => b.id === cur) ? cur : (got.activeId || got.boards[0].id)));
    } catch {
      const local: StudioBoardMeta = { id: 'local', title: 'Моя доска', createdAt: '', updatedAt: new Date().toISOString(), nodeCount: 0, preview: [] };
      setBoards([local]);
      setPrimaryId('local');
      setActiveBoardId('local');
    }
  }, []);
  useEffect(() => { void loadBoards(); }, [loadBoards]);

  const refreshRuns = useCallback(() => {
    studioApi.runs().then((r) => setRuns(r.runs)).catch(() => undefined);
  }, []);

  const applyImage = useCallback((image: StudioImage, insights?: StudioInsights) => {
    setState((s) => (s ? {
      ...s,
      images: s.images.some((i) => i.id === image.id) ? s.images.map((i) => (i.id === image.id ? image : i)) : [image, ...s.images],
      insights: insights ?? s.insights,
    } : s));
    setRuns((prev) => prev.map((run) => (run.image?.id === image.id ? { ...run, image } : run)));
    setMarksFor((cur) => (cur?.id === image.id ? image : cur));
  }, []);

  // Живой ход агента и готовый результат — из того же сокета, что у «Ядра».
  useEffect(() => realtime.subscribe((event) => {
    const e = event as { type?: string; runId?: string; image?: StudioImage | null; error?: string; note?: string; message?: CoreMessage };
    if (e.type === 'core_message' && e.message) {
      const message = e.message;
      if (message.role !== 'agent') return;
      setRuns((prev) => prev.map((run) => {
        const byId = run.agentMessageId && run.agentMessageId === message.id;
        const byThread = !run.agentMessageId && run.threadId === message.threadId;
        if (!byId && !byThread) return run;
        const agent = agentView(message);
        const failed = agent.failed || agent.status === 'failed';
        return {
          ...run, agentMessageId: message.id, agentMessage: agent,
          status: failed && !run.image ? 'failed' : run.status,
          error: failed && !run.image ? (agent.body || 'Агент завершился с ошибкой') : run.error,
        };
      }));
      return;
    }
    if (e.type !== 'studio_ready' || !e.runId) return;
    const image = e.image || null;
    setRuns((prev) => {
      let found = false;
      const next = prev.map((run) => {
        if (run.id !== e.runId) return run;
        found = true;
        return { ...run, image, error: e.error || '', status: image ? 'done' as const : 'failed' as const, doneAt: new Date().toISOString() };
      });
      if (!found) window.setTimeout(refreshRuns, 300);
      return next;
    });
    if (image) {
      setState((s) => (s ? { ...s, images: s.images.some((i) => i.id === image.id) ? s.images.map((i) => (i.id === image.id ? image : i)) : [image, ...s.images] } : s));
      if (e.note) showToast(e.note.slice(0, 160), 'info');
    } else if (e.error) {
      showToast(e.error, 'error');
    }
  }), [refreshRuns]);

  // Страховка на случай пропущенного события: пока есть «рисую», сверяемся с сервером.
  const hasWorking = runs.some((r) => r.status === 'working');
  useEffect(() => {
    if (!hasWorking) return undefined;
    const timer = window.setInterval(refreshRuns, 6000);
    return () => window.clearInterval(timer);
  }, [hasWorking, refreshRuns]);

  const startRun = useCallback(async (input: RunInput): Promise<StudioRunBlock> => {
    if (!state) throw new Error('Студия ещё загружается');
    const agent = state.agents[0];
    if (!agent) throw new Error('Рисует агент «Ядра» по подписке: подключите GPT в настройках «Ядра»');
    const worker = input.model ? `${agent.id}:${input.model}` : agent.id;
    const got = await studioApi.generate({
      prompt: input.prompt, agent: worker, aspect: input.aspect, refs: input.refs, imageRefs: input.imageRefs,
      parentId: input.parent?.id, useStyle: input.useStyle, effort: input.effort, threadId: input.threadId,
    });
    const refs = [
      ...input.refs.map((id) => state.refs.find((r) => r.id === id)),
      ...input.imageRefs.map((id) => state.images.find((i) => i.id === id)),
    ]
      .filter((r): r is StudioRef | StudioImage => Boolean(r))
      .map((r) => ({ id: r.id, name: r.name || 'Изображение', url: r.url, kindLabel: 'Изображение' }));
    const optimistic: StudioRunBlock = {
      id: got.runId, threadId: got.threadId, prompt: input.prompt, aspect: input.aspect,
      agent: agent.id, agentLabel: got.agent, model: got.model, effort: got.effort, useStyle: input.useStyle,
      parentId: input.parent?.id || null, refs, agentMessageId: got.agentMessageId, agentMessage: null, image: null,
      error: '', status: 'working', createdAt: new Date().toISOString(), doneAt: null,
    };
    setRuns((prev) => [optimistic, ...prev.filter((r) => r.id !== got.runId)]);
    window.setTimeout(refreshRuns, 1200);
    return optimistic;
  }, [state, refreshRuns]);

  const refine = useCallback((image: StudioImage) => {
    setRefineSeed({ image, nonce: Date.now() });
    setOpen(null);
    setMarksFor(null);
    setTab('create');
  }, []);

  const patchImage = useCallback((image: StudioImage, change: Parameters<typeof studioApi.patchImage>[1]) => {
    studioApi.patchImage(image.id, change)
      .then((got) => applyImage(got.image, got.insights))
      .catch((e) => showToast(e instanceof Error ? e.message : 'Не сохранилось', 'error'));
  }, [applyImage]);

  // Метки правок сохраняются прямо с доски: блок остаётся на месте и сразу
  // показывает новые номера, следующая генерация получает их в запросе.
  const saveMarks = useCallback(async (image: StudioImage, marks: StudioMark[]) => {
    const got = await studioApi.patchImage(image.id, { marks });
    applyImage(got.image, got.insights);
  }, [applyImage]);

  const activeBoardTitle = boards.find((board) => board.id === activeBoardId)?.title || 'Доска';

  const openBoard = useCallback((id: string) => {
    setActiveBoardId(id);
    setBoardsOpen(false);
  }, []);

  const createBoard = useCallback(async () => {
    try {
      const got = await studioApi.createBoard({ title: 'Новая доска' });
      setBoardsOpen(false);
      await loadBoards();
      setActiveBoardId(got.id);
      showToast('Доска создана', 'success');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не создалось', 'error');
    }
  }, [loadBoards]);

  const renameBoard = useCallback(async (id: string, title: string) => {
    try {
      await studioApi.renameBoard(id, title);
      await loadBoards();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не переименовалось', 'error');
    }
  }, [loadBoards]);

  const duplicateBoard = useCallback(async (id: string) => {
    try {
      const doc = await studioApi.boardDoc(id);
      const got = await studioApi.createBoard({ title: `${doc.title} (копия)`, board: doc.board });
      setBoardsOpen(false);
      await loadBoards();
      setActiveBoardId(got.id);
      showToast('Копия доски создана', 'success');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не скопировалось', 'error');
    }
  }, [loadBoards]);

  const deleteBoard = useCallback(async (board: StudioBoardMeta) => {
    if (!await askConfirm({
      title: `Удалить доску «${board.title}»?`,
      text: 'Раскладка блоков удалится. Картинки и запуски останутся в галерее и истории.',
      confirm: 'Удалить', tone: 'danger',
    })) return;
    try {
      const got = await studioApi.deleteBoard(board.id);
      await loadBoards();
      setActiveBoardId((cur) => (cur === board.id ? got.activeId : cur));
      showToast('Доска удалена', 'success');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не удалилось', 'error');
    }
  }, [loadBoards]);

  const opened = state?.images.find((i) => i.id === open) ?? null;

  return (
    <div className="nx-page nst-page">
      <div className="nst-page-inner" data-wide="">
        <header className="nx-page-head nst-head">
          <button type="button" className="nx-icon-btn nx-page-back" aria-label="Назад в «Ещё»" onClick={() => navigate(paths.more)}><ChevronLeft size={20} /></button>
          <h1>Студия</h1>
          <div className="nst-switch" role="tablist" aria-label="Разделы студии">
            {TABS.map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
                {t.id === 'create' ? <LayoutGrid size={14} aria-hidden="true" /> : t.id === 'gallery' ? <Images size={14} aria-hidden="true" /> : <BookmarkPlus size={14} aria-hidden="true" />}
                {t.label}{state && t.id === 'refs' && state.refs.length ? <span className="nst-switch-count">{state.refs.length}</span> : null}
              </button>
            ))}
          </div>
        </header>

        {error ? (
          <div className="nst-sections"><div className="nst-sections-inner"><div className="nx-state" data-tone="danger" role="alert"><AlertCircle size={24} aria-hidden="true" /><p>{error}</p></div></div></div>
        ) : !state ? (
          <div className="nst-sections"><div className="nst-sections-inner"><div className="nx-state"><Spinner size={22} label="Открываю студию" /></div></div></div>
        ) : tab === 'create' ? (
          activeBoardId ? (
            <div className="nst-canvas-host">
              <StudioCanvas state={state} runs={runs} startRun={startRun} refineSeed={refineSeed} onRefineSeed={() => setRefineSeed(null)}
                onOpenImage={setOpen} onSaveMarks={saveMarks} onImageAdded={applyImage} onRefresh={refreshRuns}
                onRate={(image, value) => patchImage(image, { rating: image.rating === value ? 0 : value })}
                onFavorite={(image) => patchImage(image, { favorite: !image.favorite })}
                boardId={activeBoardId} boardTitle={activeBoardTitle} mergeHistory={activeBoardId === primaryId}
                onOpenBoards={() => { setBoardsOpen(true); void loadBoards(); }} />
            </div>
          ) : (
            <div className="nst-sections"><div className="nst-sections-inner"><div className="nx-state"><Spinner size={22} label="Открываю доски" /></div></div></div>
          )
        ) : (
          <div className="nst-sections nx-scroll-y">
            <div className="nst-sections-inner">
              {!state.agents.length && (
                <p className="nst-banner" role="status">
                  Рисует агент «Ядра» по вашей подписке — GPT встроенным генератором картинок.
                  Подключите GPT: Настройки → Ядро. Без него студия хранит галерею и референсы, но рисовать не сможет.
                </p>
              )}
              {tab === 'gallery' && <GalleryTab state={state} onOpen={setOpen} />}
              {tab === 'refs' && <RefsTab state={state} onChange={load} onUse={() => { setTab('create'); showToast('Референсы доступны агенту в «Ядре» — на доске соединяйте изображения с моделью', 'info'); }} />}
            </div>
          </div>
        )}
      </div>

      {boardsOpen && (
        <BoardsSheet boards={boards} activeId={activeBoardId} onOpen={openBoard} onCreate={createBoard}
          onRename={renameBoard} onDuplicate={duplicateBoard} onDelete={deleteBoard} onClose={() => setBoardsOpen(false)} />
      )}
      {opened && state && (
        <ImageSheet image={opened} refs={state.refs} images={state.images} onClose={() => setOpen(null)}
          onChanged={applyImage} onRemoved={() => { setOpen(null); load(); }} onRefAdded={load}
          onRefine={refine} onEditMarks={(image) => { setOpen(null); setMarksFor(image); }} onOpen={setOpen} />
      )}
      {marksFor && (
        <MarksSheet image={marksFor} onClose={() => setMarksFor(null)} onSaved={applyImage}
          onRefine={(image) => { setMarksFor(null); refine(image); }} />
      )}
    </div>
  );
}

// ── Галерея ─────────────────────────────────────────────────────────────────

const GALLERY_FILTERS = [
  { id: 'all', label: 'Все' }, { id: 'liked', label: 'Понравились' }, { id: 'fav', label: 'Избранное' }, { id: 'chat', label: 'От агентов' }, { id: 'new', label: 'Без оценки' },
] as const;

function GalleryTab({ state, onOpen }: { state: StudioState; onOpen: (id: string) => void }) {
  const [filter, setFilter] = useState<(typeof GALLERY_FILTERS)[number]['id']>('all');
  const [q, setQ] = useState('');
  const items = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return state.images.filter((i) => {
      if (filter === 'liked' && i.rating <= 0) return false;
      if (filter === 'fav' && !i.favorite) return false;
      if (filter === 'chat' && i.source !== 'chat') return false;
      if (filter === 'new' && i.rating !== 0) return false;
      const hay = `${i.prompt} ${i.name} ${i.note} ${i.tags.join(' ')}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [state.images, filter, q]);
  return (
    <>
      <div className="nst-bar">
        <nav className="nx-segment" aria-label="Фильтр">
          {GALLERY_FILTERS.map((f) => <button key={f.id} type="button" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>{f.label}</button>)}
        </nav>
        <SearchField value={q} onChange={setQ} placeholder="Запрос, имя, метка" label="Поиск по галерее" />
      </div>
      {!items.length ? (
        <div className="nx-state"><Images size={26} aria-hidden="true" /><p>{state.images.length ? 'Ничего не нашлось.' : 'Здесь появится всё, что вы и агенты нарисуете.'}</p></div>
      ) : (
        <div className="nst-grid">{items.map((i) => <Thumb key={i.id} image={i} onOpen={onOpen} />)}</div>
      )}
    </>
  );
}

function Thumb({ image, onOpen }: { image: StudioImage; onOpen: (id: string) => void }) {
  return (
    <button type="button" className="nst-thumb" onClick={() => onOpen(image.id)} title={image.prompt} data-rating={image.rating || undefined}>
      <img src={image.url} alt={image.prompt} loading="lazy" />
      <span className="nst-badges">
        {image.favorite && <Star size={12} fill="currentColor" aria-label="В избранном" />}
        {image.rating > 0 && <ThumbsUp size={12} aria-label="Понравилось" />}
        {image.rating < 0 && <ThumbsDown size={12} aria-label="Не понравилось" />}
        {image.source === 'chat' && <Sparkles size={12} aria-label="Нарисовано агентом в чате" />}
      </span>
    </button>
  );
}

// ── Референсы ───────────────────────────────────────────────────────────────

function RefsTab({ state, onChange, onUse }: { state: StudioState; onChange: () => void; onUse: (ref: StudioRef) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<StudioRef | null>(null);
  const [kind, setKind] = useState('style');

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    try {
      const { uploadFileWithProgress } = await import('@/shared/api/uploadFile');
      const keys: string[] = [];
      let first = '';
      for (const file of Array.from(files).slice(0, 10)) {
        if (!/^image\//.test(file.type)) { showToast(`«${file.name}» — не картинка`, 'error'); continue; }
        const up = await uploadFileWithProgress(file, () => undefined);
        keys.push(up.key);
        if (!first) first = file.name.replace(/\.[^.]+$/, '');
      }
      // Несколько выбранных файлов — один референс с несколькими картинками,
      // чтобы они прикладывались к запросу вместе.
      if (keys.length) await studioApi.addRef({ keys, kind, name: first || 'Референс' });
      onChange();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не загрузилось', 'error');
    } finally { setBusy(false); if (input.current) input.current.value = ''; }
  }

  return (
    <>
      <div className="nst-bar">
        <label className="nst-kindpick">Тип новых
          <select className="nx-field" value={kind} onChange={(e) => setKind(e.target.value)}>
            {Object.entries(state.kinds).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <button type="button" className="nx-primary" disabled={busy} onClick={() => input.current?.click()}>
          {busy ? <Spinner size={14} /> : <ImagePlus size={15} aria-hidden="true" />} Добавить картинки
        </button>
        <input ref={input} type="file" accept="image/*" multiple hidden onChange={(e) => void upload(e.target.files)} />
      </div>
      <p className="nst-hint">Референс — пример: ваш стиль, герой, продукт, логотип, фон. В одном референсе может быть несколько картинок — все прикладываются к запросу. Агенты в чате видят библиотеку и берут нужное сами.</p>
      {!state.refs.length ? (
        <div className="nx-state"><BookmarkPlus size={26} aria-hidden="true" /><p>Референсов пока нет. Добавьте несколько — рисовать «в вашем стиле» станет проще.</p></div>
      ) : (
        <div className="nst-grid nst-refgrid">
          {state.refs.map((r) => (
            <article key={r.id} className="nst-ref">
              <img src={r.url} alt={r.name} loading="lazy" />
              <div className="nst-ref-body">
                <b title={r.name}>{r.name}</b>
                <span className="nst-kind">{r.kindLabel}{(r.images?.length || 1) > 1 ? ` · ${r.images.length} фото` : ''}{r.uses ? ` · использован ${r.uses}` : ''}</span>
                {r.note && <p>{r.note}</p>}
                <div className="nst-ref-actions">
                  <button type="button" className="nx-ghost" onClick={() => onUse(r)}><Wand2 size={13} aria-hidden="true" /> Использовать</button>
                  <button type="button" className="nx-icon-btn" aria-label={`Изменить ${r.name}`} onClick={() => setEdit(r)}><Pencil size={14} /></button>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
      {edit && <RefSheet ref_={edit} kinds={state.kinds} onClose={() => setEdit(null)} onImagesChanged={onChange}
        onChanged={() => { setEdit(null); onChange(); }} />}
    </>
  );
}

function RefSheet({ ref_, kinds, onClose, onChanged, onImagesChanged }: {
  ref_: StudioRef; kinds: Record<string, string>; onClose: () => void; onChanged: () => void; onImagesChanged: () => void;
}) {
  const [name, setName] = useState(ref_.name);
  const [kind, setKind] = useState(ref_.kind);
  const [note, setNote] = useState(ref_.note);
  const [images, setImages] = useState<Array<{ url: string; mime: string; size: number }>>(() =>
    ref_.images?.length ? ref_.images : [{ url: ref_.url, mime: 'image/png', size: 0 }]);
  const [busy, setBusy] = useState(false);
  const [imagesBusy, setImagesBusy] = useState(false);
  const imageInput = useRef<HTMLInputElement>(null);

  const save = async () => {
    setBusy(true);
    try { await studioApi.patchRef(ref_.id, { name, kind, note }); onChanged(); } catch (e) { showToast(e instanceof Error ? e.message : 'Не сохранилось', 'error'); setBusy(false); }
  };
  const remove = async () => {
    if (!await askConfirm({ title: `Удалить референс «${ref_.name}»?`, confirm: 'Удалить', tone: 'danger' })) return;
    try { await studioApi.deleteRef(ref_.id); onChanged(); } catch (e) { showToast(e instanceof Error ? e.message : 'Не удалилось', 'error'); }
  };

  async function addImages(files: FileList | null) {
    if (!files?.length) return;
    setImagesBusy(true);
    try {
      const { uploadFileWithProgress } = await import('@/shared/api/uploadFile');
      let next = images;
      for (const file of Array.from(files).slice(0, Math.max(0, MAX_REF_IMAGES - next.length))) {
        if (!/^image\//.test(file.type)) { showToast(`«${file.name}» — не картинка`, 'error'); continue; }
        const up = await uploadFileWithProgress(file, () => undefined);
        const got = await studioApi.addRefImage(ref_.id, { key: up.key });
        next = got.ref.images;
        setImages(next);
      }
      onImagesChanged();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не загрузилось', 'error');
    } finally {
      setImagesBusy(false);
      if (imageInput.current) imageInput.current.value = '';
    }
  }

  async function removeImage(index: number) {
    if (images.length <= 1) return;
    setImagesBusy(true);
    try {
      const got = await studioApi.deleteRefImage(ref_.id, index);
      setImages(got.ref.images);
      onImagesChanged();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не удалилось', 'error');
    } finally {
      setImagesBusy(false);
    }
  }

  return (
    <Sheet title="Референс" onClose={onClose} busy={busy || imagesBusy}
      footer={(<>
        <button type="button" className="nx-ghost" data-tone="danger" onClick={() => void remove()}><Trash2 size={15} aria-hidden="true" /> Удалить</button>
        <span style={{ flex: 1 }} />
        <button type="button" className="nx-ghost" onClick={onClose}>Отмена</button>
        <button type="button" className="nx-primary" disabled={busy || imagesBusy || !name.trim()} onClick={() => void save()}>Сохранить</button>
      </>)}>
      <div className="nst-edit">
        <div className="nst-refimages">
          {images.map((img, index) => (
            <span key={`${img.url}-${index}`} className="nst-refimage">
              <img src={img.url} alt="" />
              {images.length > 1 && (
                <button type="button" aria-label={`Убрать картинку ${index + 1}`} disabled={imagesBusy}
                  onClick={() => void removeImage(index)}><Trash2 size={12} /></button>
              )}
            </span>
          ))}
          {images.length < MAX_REF_IMAGES && (
            <button type="button" className="nst-refimage-add" disabled={imagesBusy} onClick={() => imageInput.current?.click()}>
              {imagesBusy ? <Spinner size={16} /> : <ImagePlus size={16} aria-hidden="true" />}
              <span>Добавить</span>
            </button>
          )}
        </div>
        <input ref={imageInput} type="file" accept="image/*" multiple hidden onChange={(e) => void addImages(e.target.files)} />
        <p className="nst-hint">Все картинки референса уйдут в запрос вместе. Обложка — первая.</p>
        <label className="nx-label">Название<input className="nx-field" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} /></label>
        <label className="nx-label">Что это
          <select className="nx-field" value={kind} onChange={(e) => setKind(e.target.value)}>
            {Object.entries(kinds).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <label className="nx-label">Пояснение для модели
          <textarea className="nx-field" rows={3} value={note} onChange={(e) => setNote(e.target.value)} maxLength={600} placeholder="Например: «оранжевая палитра, плоская графика, без теней»" />
        </label>
      </div>
    </Sheet>
  );
}
