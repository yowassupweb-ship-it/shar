import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { isCompactLayout, useCompactLayout } from '@/shared/layout/policy';
import { useShellOptions } from '@/shared/shell/ShellContext';
import { links, paths } from '@/shared/navigation/routes';
import { useSectionDestination } from '@/shared/navigation/sectionMemory';
import Splitter from '@/shared/ui/Splitter';
import { SectionGlyph } from '@/shared/ui/SectionGlyphs';
import ChatsPanel from './ChatsPanel';
import Conversation from './Conversation';
import { openChat, setPanel, useChatStore } from './store';

/**
 * Раздел «Чаты» нового шара: каркас с меню, список, переписка.
 *
 * Адрес чата — `?chat=<id>`: уведомление открывает нужную переписку сразу,
 * без главной страницы аккаунта. Первый кадр строится из локального кэша,
 * сеть только догоняет.
 */

function readChatParam(): string | null {
  if (typeof window === 'undefined') return null;
  return new URLSearchParams(window.location.search).get('chat');
}

/** Шаг истории нового чата. nxPushed — под ним лежит список, «назад» ведёт
 *  туда; иначе (открыли по ссылке) «назад» увёл бы со страницы. nxPanel —
 *  поверх переписки открыт профиль (только телефон, см. Conversation). */
type HistState = { nxChat?: string | null; nxPushed?: boolean; nxPanel?: string } | null;

function writeChatParam(chatId: string | null, push: boolean) {
  const url = new URL(window.location.href);
  if (chatId) url.searchParams.set('chat', chatId);
  else url.searchParams.delete('chat');
  const prev = window.history.state as HistState;
  const state: HistState = { nxChat: chatId, nxPushed: Boolean(chatId) && (push || Boolean(prev?.nxPushed)) };
  if (push) window.history.pushState(state, '', url);
  else window.history.replaceState(state, '', url);
}

const subscribeNoop = () => () => {};
/** Переписка не бывает уже этого: не хватает места рядом со списком — раздел переходит на один экран за раз, как на телефоне. */
const MIN_CHAT_WIDTH = 200;
const DEFAULT_SIDEBAR = 360;

export default function ChatsScreen() {
  const mounted = useSyncExternalStore(subscribeNoop, () => true, () => false);
  const narrow = useCompactLayout();
  const activeChatId = useChatStore((s) => s.activeChatId);
  const accountId = useChatStore((s) => s.me?.id);
  useSectionDestination(String(accountId ?? ''), paths.chats, activeChatId ? links.chat(activeChatId) : paths.chats);
  const layoutRef = useRef<HTMLDivElement>(null);
  // Места может не хватать и на широком окне: рядом открыта панель «Ядра», окно узкое, приложение на втором мониторе.
  // Тогда, как на телефоне, — один экран за раз: список или переписка (раскладка телефона по ширине окна сюда не доходит).
  const [compact, setCompact] = useState(false);
  const compactRef = useRef(false);
  const mounted0 = mounted;
  useLayoutEffect(() => {
    const el = layoutRef.current;
    if (!el) return undefined;
    const measure = () => {
      const side = parseInt(getComputedStyle(el).getPropertyValue('--cxn-sidebar'), 10) || DEFAULT_SIDEBAR;
      const next = el.clientWidth > 0 && el.clientWidth < side + MIN_CHAT_WIDTH;
      compactRef.current = next;
      setCompact((was) => (was === next ? was : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mounted0]);
  const isNarrow = useCallback(() => isCompactLayout() || compactRef.current, []);

  // Соединение и список чатов подняты в общем каркасе (NxRoot) и живут между
  // разделами. Здесь — только какой чат открыт: из адреса при входе, никакой —
  // при уходе в другой раздел (иначе чат «читался» бы из Контактов).
  useLayoutEffect(() => {
    openChat(readChatParam());
    return () => openChat(null);
  }, []);

  // Назад/вперёд в браузере и системный жест «назад» на телефоне. Профиль на
  // телефоне — свой шаг истории (см. Conversation): «назад» сперва закрывает его.
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const st = useChatStore.getState();
      if (st.panel === 'profile' && (e.state as HistState)?.nxPanel !== 'profile') setPanel(null);
      const id = readChatParam();
      if (id !== st.activeChatId) {
        if (!id && (isCompactLayout() || compactRef.current)) setPanel(null);
        openChat(id);
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Нажали на уведомление при уже открытом окне — открываем чат без перезагрузки.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const id = String((e as CustomEvent).detail || '');
      if (!id) return;
      writeChatParam(id, false);
      openChat(id);
    };
    window.addEventListener('nx:open-chat', onOpen);
    return () => window.removeEventListener('nx:open-chat', onOpen);
  }, []);

  const open = useCallback((chatId: string) => {
    if (chatId === useChatStore.getState().activeChatId) return;
    // На узком экране открытие чата — новый экран: «назад» ведёт в список.
    writeChatParam(chatId, isNarrow() && !useChatStore.getState().activeChatId);
    openChat(chatId);
  }, [isNarrow]);

  const back = useCallback(function goBack() {
    const st = window.history.state as HistState;
    // Сверху шаг профиля — сначала снимаем его, потом уходим из переписки.
    if (st?.nxPanel) {
      window.addEventListener('popstate', () => goBack(), { once: true });
      window.history.back();
      return;
    }
    // На телефоне панель эмодзи принадлежит переписке и уходит с ней.
    if (isNarrow()) setPanel(null);
    if (st?.nxPushed) window.history.back();
    else { writeChatParam(null, false); openChat(null); }
  }, [isNarrow]);

  useShellOptions({
    navHidden: narrow && Boolean(activeChatId),
    onReselect: () => { if (useChatStore.getState().activeChatId) back(); },
  });

  if (!mounted) return null;

  return (
    <div ref={layoutRef} className="cxn" data-pane={activeChatId ? 'chat' : 'list'} data-compact={compact ? 'true' : undefined}>
      <ChatsPanel activeChatId={activeChatId} onOpen={open} />
      {!narrow && !compact && (
        <Splitter
          containerRef={layoutRef}
          cssVar="--cxn-sidebar"
          storageKey="nx:chats-sidebar-width"
          min={280}
          max={560}
          initial={360}
          label="Ширина списка чатов"
        />
      )}
      {activeChatId ? (
        <Conversation chatId={activeChatId} onBack={back} compact={compact} />
      ) : (
        <section className="cxn-main" aria-label="Переписка">
          <div className="nx-state cxn-empty">
            <SectionGlyph id="chats" size={72} />
            <h2>Выберите чат</h2>
            <p>Переписка откроется здесь.</p>
          </div>
        </section>
      )}
    </div>
  );
}
