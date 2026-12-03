import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { AlertCircle, ArrowLeft, ArrowUp, ArrowUpRight, Check, CheckCheck, CheckCircle2, Circle, CornerDownRight, Mail, MessageSquare, MessagesSquare, MoreHorizontal, Paperclip, Pencil, Plus, Smile, Trash2, X } from 'lucide-react';
import { SocialToolIcon } from '@/shared/ui/CoreIcon';
import { RichInput, type RichInputHandle } from '@/features/chat';
import { uploadFileWithProgress } from '@/shared/api/uploadFile';
import { links, paths } from '@/shared/navigation/routes';
import { realtime } from '@/shared/realtime/realtime';
import { SearchField } from '@/shared/ui/SearchField';
import { askConfirm, Menu, MenuItem, Sheet, type MenuAnchor } from '@/shared/ui/overlay';
import { Spinner } from '@/shared/ui/Spinner';
import { showToast } from '@/shared/ui/Toast';
import { useLongPress } from '@/shared/ui/useLongPress';
import { deleteMessage, editMessage, listDialogs, loadDialog, markHandled, sendToDialog, writePrivate, type DialogMessage, type OutFile, type Platform, type SocialDialog } from './api';
import { Linkified } from './Linkified';
import { SocialAvatar } from './SocialAvatar';

// Панель эмодзи — та же, что в чате (без стикеров: их во ВКонтакте и MAX из Шара не отправить).
// Панель эмодзи грузится отдельным куском, а не через публичный API (иначе тянулся бы весь чат).
const EmojiTab = lazy(() => import('@/features/chat/EmojiPanel').then((m) => ({ default: m.EmojiTab })));

const NARROW = '(max-width: 760px)';
const subscribeNarrow = (cb: () => void) => {
  const mq = window.matchMedia(NARROW);
  mq.addEventListener('change', cb);
  return () => mq.removeEventListener('change', cb);
};

const PICTURE_LABELS = new Set(['Фото', 'Стикер', 'Граффити']);

const KIND_LABEL: Record<SocialDialog['kind'], string> = { private: 'Личные сообщения', business: 'Личные сообщения', group: 'Беседа', comments: 'Комментарии' };

function when(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
}

const timeOf = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '');

/**
 * Где остановились, как в чатах Шара: какой диалог был открыт на каждой вкладке и до какого сообщения
 * дочитали в каждом диалоге. В памяти — для мгновенного возврата из другого раздела, в sessionStorage — на
 * случай перезагрузки. Внизу переписки позицию не храним: туда диалог и так открывается.
 */
type Spot = { id: string; offset: number };
const memory = new Map<string, string>();
function remember(key: string, value: string | null) {
  if (value) memory.set(key, value); else memory.delete(key);
  try {
    if (value) sessionStorage.setItem(key, value); else sessionStorage.removeItem(key);
  } catch { /* ignore */ }
}
function recall(key: string): string | null {
  const mem = memory.get(key);
  if (mem) return mem;
  try { return sessionStorage.getItem(key); } catch { return null; }
}
const openKey = (mode: string) => `nx:social-open:${mode}`;
const spotKey = (dialogId: string) => `nx:social-scroll:${dialogId}`;
function readSpot(dialogId: string): Spot | null {
  try { return JSON.parse(recall(spotKey(dialogId)) || 'null'); } catch { return null; }
}
const NEAR_BOTTOM = 40;
const nearBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM;
/** Верх строки в координатах содержимого ленты. */
const topIn = (scroller: HTMLElement, el: HTMLElement) => el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;

/**
 * Диалоги с клиентами — все площадки в одной системе: слева список (ВКонтакте и MAX вместе, свежие
 * сверху, «ждёт ответа» — точкой), справа переписка и ответ. Две вкладки раздела — один экран в двух
 * режимах: «Диалоги» (личные и беседы) и «Комментарии» (автор под постом). Открытый диалог — в адресе (?dialog=…),
 * на него ведёт ссылка из карточки в чате. Новое сообщение или чужой ответ приходят событием
 * social_changed — список и открытый диалог обновляются сами.
 */
/** Диалоги и комментарии — одной лентой, свежие сверху; у каждой строки подписано, что это и откуда. */
export default function DialogsTab() {
  const mode = 'all';
  const [params, setParams] = useSearchParams();
  const openId = params.get('dialog');
  const narrow = useSyncExternalStore(subscribeNarrow, () => window.matchMedia(NARROW).matches, () => false);
  const [waitingOnly, setWaitingOnly] = useState(false);
  const [platform, setPlatform] = useState<Platform | ''>('');
  // Кому написали: сообществу (комментарии, группа обсуждения, сообщения сообществу) или боту (личная переписка с ботом).
  const [to, setTo] = useState<'community' | 'bot' | ''>('');
  const [q, setQ] = useState('');
  const [list, setList] = useState<Awaited<ReturnType<typeof listDialogs>> | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0); // social_changed по открытому диалогу

  const load = useCallback(() => {
    listDialogs(mode, { waiting: waitingOnly, platform, q, to }).then((d) => { setList(d); setError(''); }).catch((e: Error) => setError(e.message));
  }, [mode, waitingOnly, platform, q, to]);
  useEffect(() => { const t = window.setTimeout(load, q ? 250 : 0); return () => window.clearTimeout(t); }, [load, q]);
  useEffect(() => realtime.subscribe((event) => {
    const e = event as { type?: string; dialogId?: string };
    if (e.type !== 'social_changed') return;
    load();
    if (e.dialogId && e.dialogId === openId) setTick((n) => n + 1);
  }), [load, openId]);

  const open = (id: string | null) => {
    const next = new URLSearchParams(params);
    if (id) next.set('dialog', id); else next.delete('dialog');
    setParams(next, { replace: !narrow });
  };

  // Вернулись в раздел без диалога в адресе — открываем тот, на котором ушли. Закрыли диалог сами
  // (назад к списку на телефоне) — забываем.
  const restoring = useRef(!openId && Boolean(recall(openKey(mode))));
  useEffect(() => {
    if (restoring.current) {
      restoring.current = false;
      const last = recall(openKey(mode));
      if (last) {
        const next = new URLSearchParams(params);
        next.set('dialog', last);
        setParams(next, { replace: true });
        return;
      }
    }
    remember(openKey(mode), openId);
  }, [openId, mode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Открытый диалог виден в списке, даже если до него надо листать.
  const rows = useRef<HTMLDivElement>(null);
  const shownOpen = useRef<string | null>(null);
  useEffect(() => {
    if (!list || !openId || shownOpen.current === openId) return;
    shownOpen.current = openId;
    rows.current?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [list, openId]);

  const listPane = (
    <aside className="nsd-list" aria-label="Диалоги и комментарии">
      <div className="nsd-filters">
        <div className="nsd-filter-row">
          <div className="nx-segment" role="group" aria-label="Какие диалоги">
            <button type="button" aria-pressed={!waitingOnly} onClick={() => setWaitingOnly(false)}>Все</button>
            <button type="button" aria-pressed={waitingOnly} onClick={() => setWaitingOnly(true)}>
              Ждут ответа{list && list.waiting.dialogs + list.waiting.comments > 0 && <span className="nsd-count">{list.waiting.dialogs + list.waiting.comments}</span>}
            </button>
          </div>
          <div className="nx-segment" role="group" aria-label="Площадка">
            <button type="button" aria-pressed={platform === ''} onClick={() => setPlatform('')}>Все</button>
            <button type="button" aria-pressed={platform === 'vk'} onClick={() => setPlatform('vk')}>ВК</button>
            <button type="button" aria-pressed={platform === 'max'} onClick={() => setPlatform('max')}>MAX</button>
            <button type="button" aria-pressed={platform === 'telegram'} onClick={() => setPlatform('telegram')}>TG</button>
          </div>
        </div>
        <div className="nx-segment nsd-to" role="group" aria-label="Кому написали">
          <button type="button" aria-pressed={to === ''} onClick={() => setTo('')}>Всё</button>
          <button type="button" aria-pressed={to === 'community'} onClick={() => setTo('community')} title="Комментарии под постами, группа обсуждения, сообщения сообществу">Сообществу</button>
          <button type="button" aria-pressed={to === 'bot'} onClick={() => setTo('bot')} title="Личная переписка с ботом (Telegram, MAX)">Боту</button>
        </div>
        <SearchField value={q} onChange={setQ} placeholder="Клиент, текст, пост" label="Поиск" />
      </div>
      <div className="nsd-rows nx-scroll-y" ref={rows}>
        {error ? (
          <div className="nx-state" data-tone="danger" role="alert"><AlertCircle size={22} aria-hidden="true" /><p>{error}</p></div>
        ) : !list ? (
          <div className="nx-state"><Spinner size={20} label="Загружаю диалоги" /></div>
        ) : !list.dialogs.length ? (
          <div className="nx-state"><MessagesSquare size={24} aria-hidden="true" /><p>{q ? 'Ничего не нашлось.' : waitingOnly ? 'Все ответы даны.' : 'Пока пусто — здесь появятся сообщения клиентов и комментарии под постами.'}</p></div>
        ) : list.dialogs.map((d) => (
          <button key={d.id} type="button" className="nsd-row" aria-current={d.id === openId ? 'true' : undefined} data-waiting={d.waiting ? 'true' : undefined} onClick={() => open(d.id)}>
            <SocialAvatar platform={d.platform} name={d.title || d.clientName} seed={d.id} src={d.avatar} size={38} />
            <span className="nsd-row-text">
              <span className="nsd-row-top"><b>{d.title || d.clientName}</b><time>{when(d.lastAt)}</time></span>
              <span className="nsd-row-src" data-kind={d.kind}>{d.to === 'bot' && <b className="nsd-tag nsd-tag-bot">Боту</b>}{d.kind === 'comments' ? <><b className="nsd-tag">Комментарий</b>{d.context ? ` · Пост: ${d.context}` : d.sourceTitle ? ` · ${d.sourceTitle}` : ''}</> : `${KIND_LABEL[d.kind]}${d.kind === 'group' && d.sourceTitle && d.sourceTitle !== d.title ? ` · ${d.sourceTitle}` : ''}`}</span>
              <span className="nsd-row-last">{d.lastDir === 'out' && <span className="nsd-you">Вы: </span>}{d.lastDir === 'in' && d.handled && <span className="nsd-you">Ответ дан · </span>}{d.lastText}</span>
            </span>
            {d.waiting && <span className="nsd-dot" aria-label="Ждёт ответа" />}
          </button>
        ))}
      </div>
    </aside>
  );

  const threadPane = openId
    ? <Thread key={openId} id={openId} tick={tick} onBack={narrow ? () => open(null) : undefined} onSent={load} />
    : <section className="nsd-thread"><div className="nx-state"><SocialToolIcon size={72} aria-hidden="true" /><h2>Выберите диалог или комментарий</h2><p>Переписка с клиентом или ветка под постом — ответ уходит туда, откуда написали.</p></div></section>;

  return (
    <div className="nsd" data-narrow={narrow ? 'true' : undefined}>
      {(!narrow || !openId) && listPane}
      {(!narrow || openId) && threadPane}
    </div>
  );
}

function Thread({ id, tick, onBack, onSent }: { id: string; tick: number; onBack?: () => void; onSent: () => void }) {
  const navigate = useNavigate();
  const [data, setData] = useState<Awaited<ReturnType<typeof loadDialog>> | null>(null);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<RichInputHandle>(null);
  const [emoji, setEmoji] = useState(false);
  const [privateOpen, setPrivateOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const coarse = window.matchMedia('(pointer: coarse)').matches;
  const picker = useRef<HTMLInputElement>(null);
  // Вложения: сначала грузятся в Шар (с прогрессом), в ответ уходят уже загруженные.
  const [files, setFiles] = useState<{ key: string; name: string; type: string; progress: number; file?: OutFile; error?: boolean }[]>([]);
  const uploading = files.some((f) => !f.file && !f.error);
  // Правка своего ответа — в том же поле, как в чате Шара; начатый ответ на это время откладывается.
  const [editing, setEditing] = useState<DialogMessage | null>(null);
  const draftBeforeEdit = useRef('');
  const [menu, setMenu] = useState<{ m: DialogMessage; anchor: MenuAnchor } | null>(null);

  const [poll, setPoll] = useState(0);
  useEffect(() => {
    loadDialog(id).then((d) => { setData(d); setError(''); }).catch((e: Error) => setError(e.message));
  }, [id, tick, poll]);
  // Ждём прочтения: пока есть наши непрочитанные сообщения и площадка о прочтении сообщает (ВКонтакте), перечитываем
  // диалог раз в 15 секунд — сервер спрашивает площадку сам. Вкладка в фоне не опрашивает.
  const waitingRead = Boolean(data?.messages.some((m) => m.direction === 'out' && m.delivery === 'sent' && m.readReported));
  useEffect(() => {
    if (!waitingRead) return undefined;
    const timer = window.setInterval(() => { if (!document.hidden) setPoll((t) => t + 1); }, 15000);
    return () => window.clearInterval(timer);
  }, [waitingRead]);
  // Открыли диалог — туда, где остановились (нет записи — вниз). Новое сообщение — к низу, если и так были внизу:
  // дочитывающего выше не сдёргиваем.
  const placed = useRef(false);
  const atBottom = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (!placed.current) {
      placed.current = true;
      const spot = readSpot(id);
      const row = spot && el.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(spot.id)}"]`);
      if (row) {
        el.scrollTop = topIn(el, row) - spot.offset;
        atBottom.current = nearBottom(el);
        return;
      }
    }
    if (atBottom.current) el.scrollTop = el.scrollHeight;
  }, [data?.messages.length, id]);
  // Позицию пишем, пока листают (не чаще раза в 150 мс): первое видимое сообщение и его отступ от верха.
  const saveTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(saveTimer.current), []);
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    atBottom.current = nearBottom(el);
    if (saveTimer.current) return;
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = 0;
      const box = scroller.current;
      if (!box) return;
      if (nearBottom(box)) { remember(spotKey(id), null); return; }
      const top = box.getBoundingClientRect().top;
      const first = Array.from(box.querySelectorAll<HTMLElement>('[data-msg-id]')).find((r) => r.getBoundingClientRect().bottom > top);
      if (first) remember(spotKey(id), JSON.stringify({ id: first.dataset.msgId, offset: topIn(box, first) - box.scrollTop }));
    }, 150);
  };
  // Картинка догрузилась и сдвинула переписку — кто был внизу, остаётся внизу.
  const keepBottom = () => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  };
  // Эмодзи из панели — в поле, в место курсора.
  useEffect(() => {
    const onEmoji = (e: Event) => input.current?.insertEmoji(String((e as CustomEvent).detail || ''));
    window.addEventListener('nx:insert-emoji', onEmoji);
    return () => window.removeEventListener('nx:insert-emoji', onEmoji);
  }, []);

  const pick = (list: FileList | File[] | null) => {
    const picked = Array.from(list || []).slice(0, Math.max(0, 10 - files.length));
    for (const f of picked) {
      const key = `${f.name}-${f.size}-${Math.random().toString(36).slice(2)}`;
      setFiles((prev) => [...prev, { key, name: f.name, type: f.type || 'application/octet-stream', progress: 0 }]);
      uploadFileWithProgress(f, (p) => setFiles((prev) => prev.map((x) => (x.key === key ? { ...x, progress: p } : x))))
        .then((r) => setFiles((prev) => prev.map((x) => (x.key === key ? { ...x, progress: 100, file: { url: r.url, name: f.name, type: f.type || 'application/octet-stream' } } : x))))
        .catch(() => setFiles((prev) => prev.map((x) => (x.key === key ? { ...x, error: true } : x))));
    }
    if (picker.current) picker.current.value = '';
  };

  const toggleHandled = () => {
    if (!data) return;
    markHandled(id, !data.dialog.handled)
      .then(({ dialog }) => { setData((cur) => (cur ? { ...cur, dialog } : cur)); onSent(); })
      .catch((e: Error) => showToast(e.message, 'error'));
  };

  const replaceMessage = (m: DialogMessage) =>
    setData((cur) => (cur ? { ...cur, messages: cur.messages.map((x) => (x.id === m.id ? m : x)) } : cur));

  const startEdit = (m: DialogMessage) => {
    if (!editing) draftBeforeEdit.current = text;
    setEditing(m);
    setText(m.text);
    setEmoji(false);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.caretToEnd(); });
  };
  const cancelEdit = () => {
    setEditing(null);
    setText(draftBeforeEdit.current);
    draftBeforeEdit.current = '';
  };
  // Стрелка вверх в пустом поле — исправить свой последний ответ (как в чате).
  const editLast = () => {
    const last = [...(data?.messages || [])].reverse().find((m) => m.direction === 'out' && !m.deleted);
    if (!last?.canEdit) return false;
    startEdit(last);
    return true;
  };

  const remove = async (m: DialogMessage) => {
    const where = data?.dialog.platformLabel || 'площадки';
    const ok = await askConfirm({
      title: 'Удалить сообщение у клиента?',
      text: `Оно исчезнет в ${where}. В Шаре останется отметка «удалено».`,
      confirm: 'Удалить',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      replaceMessage((await deleteMessage(m.id)).message);
      if (editing?.id === m.id) cancelEdit();
      onSent();
    } catch (e) {
      showToast((e as Error).message, 'error');
    }
  };

  const saveEdit = () => {
    const body = text.trim();
    if (!editing || busy) return;
    if (!body || body === editing.text.trim()) { cancelEdit(); return; }
    setBusy(true);
    editMessage(editing.id, body)
      .then(({ message }) => { replaceMessage(message); cancelEdit(); onSent(); })
      .catch((e: Error) => showToast(e.message, 'error'))
      .finally(() => setBusy(false));
  };

  const send = () => {
    if (editing) { saveEdit(); return; }
    const body = text.trim();
    const ready = files.filter((f) => f.file).map((f) => f.file!);
    if ((!body && !ready.length) || busy || uploading) return;
    setBusy(true);
    sendToDialog(id, body, ready)
      .then(() => { setText(''); setFiles([]); setEmoji(false); onSent(); atBottom.current = true; return loadDialog(id).then(setData); })
      .catch((e: Error) => showToast(e.message, 'error'))
      .finally(() => setBusy(false));
  };

  if (error) return <section className="nsd-thread"><div className="nx-state" data-tone="danger" role="alert"><AlertCircle size={24} aria-hidden="true" /><p>{error}</p></div></section>;
  if (!data) return <section className="nsd-thread"><div className="nx-state"><Spinner size={22} label="Открываю диалог" /></div></section>;
  const d = data.dialog;
  const group = d.kind === 'group';
  // Файлы — в личные и беседы: в комментарии ВКонтакте сообщество из Шара вложения не прикрепит.
  const canAttach = d.kind !== 'comments' && (d.platform === 'vk' || d.platform === 'max');
  const canSend = !busy && !uploading && (Boolean(text.trim()) || files.some((f) => f.file));
  const hasFiles = (e: React.DragEvent) => canAttach && data.canReply && Array.from(e.dataTransfer.types).includes('Files');
  return (
    <section
      className="nsd-thread"
      aria-label={`Диалог: ${d.title}`}
      onDragOver={(e) => { if (!hasFiles(e)) return; e.preventDefault(); setDragging(true); }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={(e) => { if (!hasFiles(e)) return; e.preventDefault(); setDragging(false); pick(e.dataTransfer.files); }}
    >
      <header className="nsd-head">
        {onBack && <button type="button" className="nx-icon-btn" onClick={onBack} aria-label="К списку диалогов"><ArrowLeft size={18} /></button>}
        <SocialAvatar platform={d.platform} name={d.title || d.clientName} seed={d.id} src={d.avatar} size={40} />
        <div className="nsd-head-text">
          <b>{d.title}{d.clientUsername && d.kind !== 'group' ? <span> · @{d.clientUsername}</span> : null}</b>
          <span>{d.platformLabel} · {KIND_LABEL[d.kind]}{d.kind !== 'private' && d.kind !== 'business' && d.sourceTitle ? ` · ${d.sourceTitle}` : ''}{d.account && !d.sourceTitle.startsWith(d.account) ? ` · ${d.account}` : ''}</span>
        </div>
        <span className="nsd-head-links">
          {data.canPrivate && <button type="button" onClick={() => setPrivateOpen(true)}><Mail size={13} aria-hidden="true" /> Написать в ЛС</button>}
          {d.lastDir === 'in' && (
            <button type="button" onClick={toggleHandled} aria-pressed={d.handled} title="Ответили не из Шара — убрать из «Ждут ответа»">
              {d.handled ? <CheckCircle2 size={13} aria-hidden="true" /> : <Circle size={13} aria-hidden="true" />} Ответ дан
            </button>
          )}
          {d.link && <a href={d.link} target="_blank" rel="noopener noreferrer">Открыть в {d.platformLabel}<ArrowUpRight size={13} aria-hidden="true" /></a>}
          {d.chatId && <button type="button" onClick={() => navigate(links.chat(d.chatId!))}><MessageSquare size={13} aria-hidden="true" /> Чат</button>}
        </span>
      </header>
      {privateOpen && (
        <PrivateSheet dialog={d} onClose={() => setPrivateOpen(false)}
          onSent={(dialogId) => { setPrivateOpen(false); onSent(); showToast('Сообщение ушло в личные', 'success'); navigate(`${paths.social}?dialog=${encodeURIComponent(dialogId)}`); }} />
      )}
      {d.kind === 'comments' && d.context && <div className="nsd-context"><CornerDownRight size={13} aria-hidden="true" /><span>Пост: {d.context}</span></div>}
      <div className="nsd-messages nx-scroll-y" ref={scroller} onScroll={onScroll}>
        {data.messages.map((m: DialogMessage, i) => {
          const prev = data.messages[i - 1];
          const showName = m.direction === 'out' ? prev?.direction !== 'out' || prev?.authorUserId !== m.authorUserId : group && (prev?.direction !== 'in' || prev?.authorName !== m.authorName);
          return (
            <MessageRow key={m.id} m={m} showName={showName} editing={editing?.id === m.id} onLoad={keepBottom}
              onMenu={m.canEdit || m.canDelete ? (anchor) => setMenu({ m, anchor }) : undefined} />
          );
        })}
      </div>
      {menu && (
        <Menu anchor={menu.anchor} label="Сообщение" onClose={() => setMenu(null)} compact>
          {menu.m.canEdit && <MenuItem icon={<Pencil size={16} />} onSelect={() => { const m = menu.m; setMenu(null); startEdit(m); }}>Изменить</MenuItem>}
          {menu.m.canDelete && <MenuItem icon={<Trash2 size={16} />} tone="danger" onSelect={() => { const m = menu.m; setMenu(null); void remove(m); }}>Удалить у клиента</MenuItem>}
        </Menu>
      )}
      {data.canReply || editing ? (
        <div className="nsd-composer-wrap">
        {editing && (
          <div className="nsd-edit-bar">
            <Pencil size={14} aria-hidden="true" />
            <span><b>Изменение: </b>{editing.text}</span>
            <button type="button" className="nx-icon-btn" onClick={cancelEdit} aria-label="Отменить изменение"><X size={14} /></button>
          </div>
        )}
        {files.length > 0 && (
          <div className="nsd-files">
            {files.map((f) => (
              <span key={f.key} className="nsd-file" data-error={f.error ? 'true' : undefined}>
                <Paperclip size={12} aria-hidden="true" />
                <span>{f.name}</span>
                {!f.file && !f.error && <small>{f.progress}%</small>}
                {f.error && <small>не загрузился</small>}
                <button type="button" onClick={() => setFiles((prev) => prev.filter((x) => x.key !== f.key))} aria-label={`Убрать ${f.name}`}><X size={12} /></button>
              </span>
            ))}
          </div>
        )}
        {emoji && (
          <div className="nsd-emoji cxe">
            <Suspense fallback={<div className="nx-state"><Spinner size={18} label="Загружаю эмодзи" /></div>}><EmojiTab /></Suspense>
          </div>
        )}
        <div className="nsd-composer cxc-row" data-dragging={dragging ? 'true' : undefined}>
          {canAttach && !editing && (
            <>
              <input ref={picker} type="file" multiple hidden onChange={(e) => pick(e.target.files)} />
              <button type="button" className="cxc-plus" onClick={() => picker.current?.click()} disabled={files.length >= 10}
                aria-label="Прикрепить фото или файл" title="Фото или файл — до 10 за раз"><Plus size={20} strokeWidth={2.4} aria-hidden="true" /></button>
            </>
          )}
          <div className="cxn-field" data-has-text={canSend ? 'true' : undefined}>
            <label className="nx-sr" htmlFor="nsd-input">Ответ клиенту</label>
            <RichInput
              id="nsd-input"
              ref={input}
              className="cxn-input"
              value={text}
              placeholder={editing ? 'Изменить сообщение' : files.length ? 'Подпись' : `Ответ в ${d.platformLabel}`}
              enterKeyHint={coarse ? undefined : editing ? 'done' : 'send'}
              onChange={(value) => setText(value.slice(0, 4000))}
              onPasteFiles={canAttach && !editing ? pick : undefined}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && emoji) { e.preventDefault(); setEmoji(false); return; }
                if (e.key === 'Escape' && editing) { e.preventDefault(); cancelEdit(); return; }
                if (e.key === 'ArrowUp' && !text && !editing && !files.length && editLast()) { e.preventDefault(); return; }
                if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.nativeEvent.isComposing || coarse) return;
                e.preventDefault();
                send();
              }}
            />
            <button type="button" className="cxc-in-btn" aria-label="Эмодзи" aria-pressed={emoji}
              onPointerDown={(e) => e.preventDefault()} onClick={() => setEmoji((v) => !v)}>
              <Smile size={20} aria-hidden="true" />
            </button>
          </div>
          <button type="button" className="cxn-send" onClick={send} disabled={!canSend} aria-label={editing ? 'Сохранить изменение' : 'Отправить клиенту'}
            onPointerDown={(e) => e.preventDefault()}>
            {busy ? <Spinner size={16} label={editing ? 'Сохраняю' : 'Отправляю'} />
              : editing ? <Check size={18} strokeWidth={2.6} aria-hidden="true" /> : <ArrowUp size={18} strokeWidth={2.6} aria-hidden="true" />}
          </button>
        </div>
        </div>
      ) : (
        <p className="nsd-noreply">Сюда {d.platformLabel} не даёт ответить из Шара — ответьте на сайте по ссылке «Открыть в {d.platformLabel}».</p>
      )}
    </section>
  );
}

/** Сообщение переписки. Своё можно исправить или удалить: меню — кнопкой «…» при наведении, правым кликом
 *  или долгим нажатием на телефоне. Удалённое остаётся бледным зачёркнутым текстом с отметкой. */
function MessageRow({ m, showName, editing, onLoad, onMenu }: {
  m: DialogMessage; showName: boolean; editing: boolean; onLoad: () => void; onMenu?: (anchor: MenuAnchor) => void;
}) {
  const hold = useLongPress((x, y) => onMenu?.({ x, y }));
  return (
    <div className="nsd-msg" data-dir={m.direction} data-msg-id={m.id} data-editing={editing ? 'true' : undefined}>
      {showName && <span className="nsd-msg-name">{m.direction === 'out' ? m.authorName || 'Сотрудник' : m.authorName}</span>}
      <div className="nsd-msg-line">
        {onMenu && (
          <button type="button" className="nsd-msg-more nx-icon-btn" aria-label="Действия с сообщением"
            onClick={(e) => onMenu({ element: e.currentTarget, align: 'end' })}><MoreHorizontal size={16} /></button>
        )}
        <div className="nsd-bubble" data-deleted={m.deleted ? 'true' : undefined}
          onContextMenu={onMenu ? (e) => { e.preventDefault(); onMenu({ x: e.clientX, y: e.clientY }); } : undefined}
          {...(onMenu ? hold : {})}>
          {m.images?.length > 0 && !m.deleted && (
            <span className="nsd-msg-images">
              {m.images.map((src) => (
                <a key={src} href={src} target="_blank" rel="noopener noreferrer"><img src={src} alt="Вложение" loading="lazy" referrerPolicy="no-referrer" onLoad={onLoad} /></a>
              ))}
            </span>
          )}
          {m.text && <span className="nsd-msg-text"><Linkified text={m.text} /></span>}
          {m.media.length > 0 && <span className="nsd-msg-media">{(m.images?.length ? m.media.filter((x) => !PICTURE_LABELS.has(x)) : m.media).join(' · ')}{m.link ? <> — <a href={m.link} target="_blank" rel="noopener noreferrer">открыть</a></> : null}</span>}
          <span className="nsd-msg-meta">
            {m.deleted ? <span className="nsd-msg-flag"><Trash2 size={11} aria-hidden="true" /> удалено</span> : m.edited ? <span className="nsd-msg-flag">изменено</span> : null}
            <time>{timeOf(m.at)}</time>
            {m.direction === 'out' && m.delivery && (
              <span className="nsd-msg-tick" data-state={m.delivery}
                title={m.delivery === 'read' ? 'Прочитано клиентом' : m.readReported ? 'Отправлено, ещё не прочитано' : 'Отправлено. Эта площадка не сообщает о прочтении'}
                aria-label={m.delivery === 'read' ? 'Прочитано' : 'Отправлено'}>
                {m.delivery === 'read' ? <CheckCheck size={13} aria-hidden="true" /> : <Check size={13} aria-hidden="true" />}
              </span>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}

/** Личное сообщение автору комментария от имени сообщества. ВКонтакте пропустит его, только если человек
 *  разрешил сообщения от сообщества или уже писал ему, — иначе покажем причину. */
function PrivateSheet({ dialog, onClose, onSent }: { dialog: SocialDialog; onClose: () => void; onSent: (dialogId: string) => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const send = () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    writePrivate(dialog.id, text.trim())
      .then((r) => onSent(r.dialogId))
      .catch((e: Error) => { showToast(e.message, 'error'); setBusy(false); });
  };
  return (
    <Sheet
      title={`В личные: ${dialog.clientName || dialog.title}`}
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className="nx-ghost" onClick={onClose}>Отмена</button>
          <button type="button" className="nx-primary" disabled={busy || !text.trim()} onClick={send}>{busy ? 'Отправляю…' : 'Отправить в личные'}</button>
        </>
      )}
    >
      <div className="cxs-social-reply">
        {dialog.lastText && <blockquote>{dialog.lastText}</blockquote>}
        <textarea
          className="nx-field"
          rows={5}
          maxLength={4000}
          value={text}
          autoFocus
          placeholder="Текст сообщения"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send(); }}
        />
        <p className="cxs-social-hint">Уйдёт в личные сообщения {dialog.platformLabel} от имени {dialog.account || 'сообщества'}. Комментарий будет отмечен как отвеченный. Ctrl+Enter — отправить.</p>
      </div>
    </Sheet>
  );
}
