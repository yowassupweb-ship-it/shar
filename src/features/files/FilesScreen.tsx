import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { showToast } from '@/shared/ui/Toast';
import { useShellOptions } from '@/shared/shell/ShellContext';
import { Bot, Check, ChevronDown, FolderPlus, Upload } from 'lucide-react';
import { PanelOpenIcon } from '@/shared/ui/PanelIcon';
import { FolderTree } from './FolderTree';
import Splitter from '@/shared/ui/Splitter';
import { Menu, MenuItem, type MenuAnchor } from '@/shared/ui/overlay';
import { useAgentBridge } from '@/shared/core/agentBridge';
import { navigate } from '@/shared/navigation/navigate';
import { recordVisit } from '@/features/spotlight';
import { links, paths } from '@/shared/navigation/routes';
import { useSectionDestination } from '@/shared/navigation/sectionMemory';
import { AGENT_SOURCE, folderChain, getFile, myId, type CloudFolder, type FilesSource } from './api';
import CloudView, { FilesSkeleton, type CloudMenuApi } from './CloudView';
import { ChatFiles, ChatList } from './ChatFilesView';

/**
 * Раздел «Файлы» нового шара: «Мои файлы» (облако с папками), «Из чатов» и — у кого включено «Ядро» — «Агенты»
 * (всё, что присылали в переписках). Переключатель — в шапке, без сайдбара.
 *
 * Адрес — источник правды: `?folder=`, `?file=`, `?chat=`. Ссылкой можно поделиться, «назад» в браузере работает.
 */

type View =
  | { kind: 'cloud'; folderId: string | null; fileId?: string | null }
  | { kind: 'chats'; chatId: string | null; chatName?: string }
  /** Агенты: по умолчанию — файлы по дням; byChats — список чатов; chatId — файлы одного чата. */
  | { kind: 'agents'; chatId: string | null; chatName?: string; byChats?: boolean };

/** «Агенты»: вложения чатов «Ядра» и то, что сделали агенты. «Показать в чате» открывает чат «Ядра». */
const AGENTS: FilesSource = {
  ...AGENT_SOURCE,
  icon: <Bot size={20} />,
  openChat: (id) => navigate(`${paths.core}?thread=${encodeURIComponent(id)}`),
};

const subscribeNoop = () => () => {};

function readView(): View {
  const p = new URLSearchParams(window.location.search);
  if (p.has('chat')) return { kind: 'chats', chatId: p.get('chat') || null, chatName: p.get('name') || undefined };
  if (p.has('agent')) {
    const id = p.get('agent') || null;
    return id === '*chats' ? { kind: 'agents', chatId: null, byChats: true } : { kind: 'agents', chatId: id, chatName: p.get('name') || undefined };
  }
  return { kind: 'cloud', folderId: p.get('folder'), fileId: p.get('file') };
}

function viewParams(v: View, params = new URLSearchParams()) {
  for (const k of ['folder', 'file', 'chat', 'agent', 'name']) params.delete(k);
  if (v.kind === 'cloud' && v.folderId) params.set('folder', v.folderId);
  if (v.kind === 'chats' || v.kind === 'agents') {
    params.set(v.kind === 'chats' ? 'chat' : 'agent', v.kind === 'agents' && v.byChats ? '*chats' : v.chatId || '');
    if (v.chatId && v.chatName) params.set('name', v.chatName);
  }
  return params;
}

function writeView(v: View, push = true) {
  const url = new URL(window.location.href);
  viewParams(v, url.searchParams);
  if (url.href === window.location.href) return;
  if (push) window.history.pushState({ nfPushed: true }, '', url); else window.history.replaceState(window.history.state, '', url);
}

export default function FilesScreen() {
  const mounted = useSyncExternalStore(subscribeNoop, () => true, () => false);
  const [view, setView] = useState<View>(() => (typeof window === 'undefined' ? { kind: 'cloud', folderId: null } : readView()));
  const [trail, setTrail] = useState<CloudFolder[]>([]);
  const [resolving, setResolving] = useState(view.kind === 'cloud' && !!(view.folderId || view.fileId));
  const request = useRef<symbol | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [sectionMenu, setSectionMenu] = useState<MenuAnchor | null>(null);
  const cloudMenu = useRef<CloudMenuApi | null>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  /** Сколько папок и файлов в открытой папке — для заголовка боковой панели, как счётчик в «Задачах». */
  const [summary, setSummary] = useState<{ folders: number; files: number } | null>(null);
  // Дерево папок сбоку (как в «Офисе»): показать или скрыть — кнопкой у пути или Ctrl+Shift+D; помним на устройстве.
  const [treeOpen, setTreeOpen] = useState<boolean>(() => { try { return localStorage.getItem('nf:tree-v2') !== '0'; } catch { return true; } });
  const toggleTree = useCallback(() => setTreeOpen((v) => { const next = !v; try { localStorage.setItem('nf:tree-v2', next ? '1' : '0'); } catch { /* без памяти */ } return next; }), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing || view.kind !== 'cloud') return;
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.code === 'KeyD') { e.preventDefault(); toggleTree(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggleTree, view.kind]);
  const agentOn = useAgentBridge((s) => s.available);
  const cachedTrail = useRef<CloudFolder[]>([]);
  useEffect(() => { cachedTrail.current = trail; }, [trail]);

  // Папка из адреса → цепочка крошек. Файл из адреса → его папка и подсветка.
  const resolve = useCallback(async (v: View) => {
    const current = Symbol();
    request.current = current;
    setHighlight(null);
    if (v.kind !== 'cloud') { setResolving(false); return; }
    setResolving(true);
    try {
      const file = v.fileId ? await getFile(v.fileId) : null;
      if (current !== request.current) return;
      if (v.fileId && !file) {
        showToast('Файл не найден или к нему нет доступа', 'error');
        setTrail([]);
        return;
      }
      const id = file ? file.folderId : v.folderId;
      const known = cachedTrail.current.findIndex((f) => f.id === id);
      const path = !id ? [] : known >= 0 ? cachedTrail.current.slice(0, known + 1) : await folderChain(id);
      if (current !== request.current) return;
      if (id && !path.length) showToast('Папка не найдена или к ней нет доступа', 'error');
      setTrail(path);
      if (file) {
        setHighlight(file.id);
        recordVisit({ id: file.id, kind: 'file', title: file.name, subtitle: 'Файл', sub: /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(file.name) ? `img|${file.url}` : undefined, path: links.file(file.id) });
      }
    } finally {
      if (current === request.current) setResolving(false);
    }
  }, []);

  useEffect(() => {
    void resolve(readView());
    const onPop = () => { const v = readView(); setView(v); void resolve(v); };
    window.addEventListener('popstate', onPop);
    return () => { request.current = null; window.removeEventListener('popstate', onPop); };
  }, [resolve]);

  // Папка, в которой человек оказался (кликом, по крошке, по ссылке), попадает в историю посещений Spotlight.
  const here = trail[trail.length - 1];
  const destination = view.kind === 'cloud'
    ? here ? links.folder(here.id) : paths.files
    : paths.files + '?' + viewParams(view);
  useSectionDestination(resolving ? '' : myId(), paths.files, destination);
  useEffect(() => {
    if (view.kind === 'cloud' && here) recordVisit({ id: here.id, kind: 'folder', title: here.name, subtitle: 'Папка', sub: here.color || undefined, path: links.folder(here.id) });
  }, [here, view.kind]);

  const go = useCallback((v: View) => {
    request.current = null;
    setResolving(false);
    writeView(v);
    setView(v);
    setHighlight(null);
  }, []);

  const openFolder = (f: CloudFolder) => {
    setTrail((t) => [...t, f]);
    go({ kind: 'cloud', folderId: f.id });
  };
  const crumb = (i: number) => {
    setTrail((t) => t.slice(0, i + 1));
    go({ kind: 'cloud', folderId: i < 0 ? null : trail[i].id });
  };
  useShellOptions({
    navHidden: false,
    onReselect: () => { setTrail([]); go({ kind: 'cloud', folderId: null }); },
  });

  if (!mounted) return null;

  // Переключатель раздела — выпадающий список после пути: «Мои файлы / Из чатов / Агенты». Одна кнопка вместо
  // трёх вкладок, место в шапке достаётся поиску и инструментам.
  const sections: Array<{ id: View['kind']; label: string; open: () => void }> = [
    { id: 'cloud', label: 'Мои файлы', open: () => crumb(-1) },
    { id: 'chats', label: 'Из чатов', open: () => go({ kind: 'chats', chatId: null }) },
    ...(agentOn ? [{ id: 'agents' as const, label: 'Агенты', open: () => go({ kind: 'agents', chatId: null }) }] : []),
  ];
  const current = sections.find((x) => x.id === view.kind) || sections[0];
  const lead = (
    <>
      <button
        type="button"
        className="nx-ghost nf-section"
        aria-haspopup="menu"
        aria-expanded={Boolean(sectionMenu)}
        aria-label={`Раздел: ${current.label}`}
        onClick={(e) => setSectionMenu({ element: e.currentTarget, align: 'start' })}
      >
        <span>Файлы</span><ChevronDown size={14} aria-hidden="true" />
      </button>
      {sectionMenu && (
        <Menu anchor={sectionMenu} label="Раздел файлов" onClose={() => setSectionMenu(null)}>
          {sections.map((x) => (
            <MenuItem key={x.id} icon={x.id === current.id ? <Check size={15} /> : <span style={{ width: 15 }} />} onSelect={() => { setSectionMenu(null); x.open(); }}>{x.label}</MenuItem>
          ))}
        </Menu>
      )}
    </>
  );

  return (
    <main className="nfn" aria-label="Файлы">
      {view.kind === 'cloud' && (
        <div className="nf-split" ref={splitRef} data-folded={treeOpen ? undefined : 'true'}>
          {treeOpen ? (
            <aside className="nf-side" aria-label="Дерево папок">
              <FolderTree trail={trail} summary={summary}
                onCreate={() => cloudMenu.current?.createFolder()}
                onUpload={() => cloudMenu.current?.uploadFiles()}
                onFold={toggleTree}
                onOpen={(path) => { setTrail(path); go({ kind: 'cloud', folderId: path[path.length - 1]?.id ?? null }); }}
                onMenu={(folder, anchor, path) => cloudMenu.current?.openFolder(folder, anchor, path)} />
            </aside>
          ) : (
            <aside className="nf-side nf-side-rail" aria-label="Дерево папок свёрнуто">
              <button type="button" className="nf-rail-btn" onClick={toggleTree}
                title="Показать дерево папок (Ctrl+Shift+D)" aria-label="Показать дерево папок" aria-keyshortcuts="Control+Shift+D">
                <PanelOpenIcon size={18} />
              </button>
              <button type="button" className="nf-rail-btn" onClick={() => cloudMenu.current?.createFolder()}
                title="Новая папка здесь" aria-label="Новая папка здесь"><FolderPlus size={16} aria-hidden="true" /></button>
              <button type="button" className="nf-rail-btn" onClick={() => cloudMenu.current?.uploadFiles()}
                title="Загрузить в эту папку" aria-label="Загрузить в эту папку"><Upload size={16} aria-hidden="true" /></button>
            </aside>
          )}
          {treeOpen && <Splitter containerRef={splitRef} cssVar="--nf-side" storageKey="nf:tree-width" min={180} max={520} maxRatio={0.42} initial={260} label="Ширина дерева папок" />}
          {resolving ? (
            <section className="nf-view">
              <header className="nf-bar"><div className="nf-left">{lead}</div></header>
              <div className="nf-scroll"><FilesSkeleton /></div>
            </section>
          ) : <CloudView
            lead={lead}
            trail={trail}
            onOpenFolder={openFolder}
            onCrumb={crumb}
            highlightId={highlight}
            menuApi={cloudMenu}
            onSummary={setSummary}
          />}
        </div>
      )}
      {view.kind === 'chats' && !view.chatId && <ChatList lead={lead} onOpen={(c) => go({ kind: 'chats', chatId: c.chatId, chatName: c.chatName })} />}
      {view.kind === 'chats' && view.chatId && (
        <ChatFiles lead={lead} key={view.chatId} chat={{ chatId: view.chatId, chatName: view.chatName || 'Чат' }} onBack={() => go({ kind: 'chats', chatId: null })} />
      )}
      {/* «Агенты»: сначала файлы по дням, свежие выше (чаты — вторым видом); внутри чата — его файлы. */}
      {view.kind === 'agents' && !view.chatId && !view.byChats && (
        <ChatFiles lead={lead} source={AGENTS} days key="a-days" chat={{ chatId: '*', chatName: 'Файлы агентов' }} onBack={() => undefined} onSwitch={() => go({ kind: 'agents', chatId: null, byChats: true })} />
      )}
      {view.kind === 'agents' && !view.chatId && view.byChats && (
        <ChatList lead={lead} source={AGENTS} onSwitch={() => go({ kind: 'agents', chatId: null })} onOpen={(c) => go({ kind: 'agents', chatId: c.chatId, chatName: c.chatName })} />
      )}
      {view.kind === 'agents' && view.chatId && (
        <ChatFiles lead={lead} source={AGENTS} key={`a${view.chatId}`} chat={{ chatId: view.chatId, chatName: view.chatName || 'Чат с агентом' }} onBack={() => go({ kind: 'agents', chatId: null, byChats: true })} />
      )}
    </main>
  );
}
