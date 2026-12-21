import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { PinOff, Settings, type LucideIcon } from 'lucide-react';
import { CoreContour, isImageIcon } from '@/shared/ui/CoreIcon';
import { ThemeIcon } from '@/shared/ui/ThemeIcon';
import { PALETTES, useTheme } from '@/shared/theme/ThemeContext';
import { Avatar } from '@/shared/ui/Avatar';
import { Menu, MenuItem, type MenuAnchor } from '@/shared/ui/overlay';
import { useViewportSync } from '@/shared/platform/viewport';
import { useNavSide } from '@/shared/settings/navSide';
import { isTabVisible } from '@/shared/navigation/visibility';
import { paths } from '@/shared/navigation/routes';
import { sectionDestination } from '@/shared/navigation/sectionMemory';
import { useLayoutMode } from '@/shared/layout/policy';
import { navigate } from '@/shared/navigation/navigate';
import ToastContainer from '@/shared/ui/Toast';
import { toggleChatFrame } from '@/features/chat';
import SectionMenu from './SectionMenu';
import { SECTIONS, type SectionId } from './sections';
import { NavIcon } from './NavIcons';
import './shell.css';

/**
 * Каркас нового шара: область раздела и навигация по разделам.
 *
 * Навигация одна, раскладки три:
 *  - десктоп — нижняя полоса во всю ширину (строка под содержимым);
 *  - десктоп с настройкой «Нижняя панель сбоку» — вертикальная полоса слева на всю высоту.
 *    По умолчанию это узкая полоса в 40px: только значки, название раздела всплывает справа
 *    при наведении. Вторая настройка — «Показывать подписи значков»: полоса расширяется,
 *    подпись встаёт справа от значка. Аватар и «Агент» — внизу полосы (ширина — в shell.css);
 *  - телефон и узкое окно (compact, <760px) — парящая капсула над содержимым (доктрина §12).
 *    Здесь настройка не применяется: места по бокам нет, капсула остаётся как была.
 *    Раздел, открывший «деталь» (переписку, задачу), прячет капсулу через
 *    `navHidden`: на телефоне одна область за раз.
 *
 * Прокручиваемые области раздела оставляют снизу место под капсулу —
 * `padding-bottom: var(--nx-nav-space)`; когда капсула скрыта, оно равно нулю.
 *
 * На телефоне корень привязан к видимой области над клавиатурой
 * (useViewportSync); пока клавиатура открыта, капсула тоже прячется.
 */

export interface AppShellProps {
  section: SectionId;
  children: ReactNode;
  /** Счётчики на пунктах меню (непрочитанные чаты, письма). */
  badges?: Partial<Record<SectionId, number>>;
  /** Тревога на пункте меню — красный «!» с подсказкой (например, Шар выбило из почтового ящика). */
  alerts?: Partial<Record<SectionId, string>>;
  /** Какие разделы пользователь показывает в меню (visibleTabs из профиля). */
  visibleTabs?: Record<string, boolean>;
  /** Спрятать капсулу на телефоне — раздел показывает деталь. */
  navHidden?: boolean;
  /** Переход внутри того же раздела: повторный тап по активному пункту. */
  onReselect?: () => void;
  /** Кто вошёл — аватар в правом углу меню. */
  account?: { id: string; name: string; avatar?: string; subtitle?: string };
  /** Инструменты, вынесенные в меню (из «Ещё»), — со своими единичками. */
  navTools?: NavTool[];
  /** Плитку инструмента перетащили из «Ещё» на меню. */
  onNavToolDrop?: (id: string) => void;
  /** «Убрать из меню» — правый щелчок по инструменту. */
  onNavToolRemove?: (id: string) => void;
  /** Выдвижная панель справа (сейчас — «Ядро»): вторая колонка каркаса, сжимает раздел и меню. */
  side?: ReactNode;
  /** Кнопка «Агент» у аватара — открывает и закрывает панель агента (как «Поиск по Шару» в шапке). */
  agent?: { open: boolean; onToggle: () => void; controls: string };
}

/**
 * Инструмент в меню. Обычно — ссылка на свою страницу; инструмент-панель («Ядро») вместо перехода
 * открывает и закрывает панель (onToggle), а expanded подсвечивает значок, пока она открыта.
 */
export interface NavTool {
  id: string; label: string; href: string; icon: LucideIcon; tint: [string, string]; count: number;
  onToggle?: () => void; expanded?: boolean; controls?: string;
}

/** Тот же тип данных, что кладёт плитка «Ещё» при перетаскивании (features/more/navTools). */
const NAV_TOOL_DRAG = 'application/x-shar-tool';

/** Аватар в углу меню и его всплывающее меню — как в старой нижней полосе. */
function AccountButton({ account }: { account: NonNullable<AppShellProps['account']> }) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const { palette, toggleTheme } = useTheme();
  const nextPalette = PALETTES[(PALETTES.indexOf(palette) + 1) % PALETTES.length];
  const nextPaletteName = { light: 'Светлая', gray: 'Серая', graphite: 'Графитовая', black: 'Чёрная' }[nextPalette];
  return (
    <>
      <button
        type="button"
        className="nx-account"
        aria-label={`Аккаунт: ${account.name}`}
        aria-haspopup="menu"
        aria-expanded={Boolean(anchor)}
        onClick={(e) => setAnchor(anchor ? null : { element: e.currentTarget, align: 'end', side: 'above' })}
      >
        <Avatar name={account.name} seed={account.id} src={account.avatar} person online size={30} />
      </button>
      {anchor && (
        <Menu anchor={anchor} label="Аккаунт" onClose={() => setAnchor(null)}>
          <div className="nx-account-card">
            <Avatar name={account.name} seed={account.id} src={account.avatar} person online size={40} />
            <span className="nx-account-text">
              <b>{account.name}</b>
              {account.subtitle && <span>{account.subtitle}</span>}
            </span>
          </div>
          <div className="nx-menu-sep" />
          <MenuItem icon={<ThemeIcon palette={nextPalette} size={16} />} onSelect={() => { toggleTheme(); setAnchor(null); }}>
            Следующая тема: {nextPaletteName}
          </MenuItem>
          <MenuItem icon={<Settings size={16} />} onSelect={() => { setAnchor(null); navigate(paths.settings); }}>
            Настройки
          </MenuItem>
        </Menu>
      )}
    </>
  );
}

/**
 * Якорь меню для пункта навигации. В нижней полосе меню растёт от самого пункта, а в боковой полосе — справа от значка:
 * пункт узкий, и «над пунктом» уводило меню вбок по горизонтали, поверх содержимого.
 */
function railAnchor(el: HTMLElement, rail: boolean): MenuAnchor {
  if (!rail) return { element: el, align: 'start', side: 'above' };
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.right + 6), y: Math.round(r.top) };
}

const Nav = memo(function Nav({ section, badges, alerts: rawAlerts, visibleTabs, onReselect, account, navTools, onNavToolDrop, onNavToolRemove, agent, navSide, navLabels }: Omit<AppShellProps, 'children' | 'navHidden' | 'side'> & { navSide: boolean; navLabels: boolean }) {
  const listRef = useRef<HTMLUListElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const indRef = useRef<HTMLLIElement>(null);
  // Тревога у скрытого раздела иначе пропала бы — переносим её на «Ещё», откуда он открывается.
  const alerts = useMemo(() => {
    if (!rawAlerts) return rawAlerts;
    const out = { ...rawAlerts };
    for (const id of Object.keys(rawAlerts) as SectionId[]) {
      if (id !== 'more' && id !== section && !isTabVisible(visibleTabs, id)) { out.more = out.more || rawAlerts[id]; delete out[id]; }
    }
    return out;
  }, [rawAlerts, visibleTabs, section]);
  // Подписи не влезают (узкое окно, много разделов) — только иконки, подпись у открытого раздела.
  // Раньше полоса молча прокручивалась, и крайний пункт («Ещё») уезжал под аватар. Ширину полосы
  // с подписями запоминаем, чтобы вернуть их, как только место появится, без дрожания туда-обратно.
  const [compact, setCompact] = useState(false);
  const fullWidth = useRef(0);
  const [dropping, setDropping] = useState(false);
  const [toolMenu, setToolMenu] = useState<{ id: string; anchor: MenuAnchor } | null>(null);
  const [sectionMenu, setSectionMenu] = useState<{ id: SectionId; anchor: MenuAnchor } | null>(null);
  const { pathname } = useLocation();
  // Открыт инструмент, закреплённый в меню (Соцсети, Ядро и т. п.): подсвечиваем его, а не «Ещё».
  const toolCurrent = (navTools || []).some((t) => !t.onToggle && t.href === pathname);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === 'undefined') return undefined;
    const check = () => {
      // Вертикальной полосе широкие подписи не нужны вовсе. На телефоне подписи
      // у всех разделов не влезают в капсулу — она уезжает и крайний пункт
      // обрезается; там тоже переходим на «значок + подпись открытого».
      if (navSide) { setCompact(false); return; }
      setCompact((was) => {
        if (!was && list.scrollWidth > list.clientWidth + 1) { fullWidth.current = list.scrollWidth; return true; }
        if (was && list.clientWidth >= fullWidth.current) return false;
        return was;
      });
    };
    const ro = new ResizeObserver(check);
    ro.observe(list);
    check();
    return () => ro.disconnect();
  }, [visibleTabs, navTools?.length, navSide]);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;

    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey || list.scrollWidth <= list.clientWidth) return;
      // Горизонтальный жест трекпада браузер уже обрабатывает сам.
      if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;

      let delta = event.deltaY;
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) {
        const styles = window.getComputedStyle(list);
        const lineHeight = Number.parseFloat(styles.lineHeight);
        const fontSize = Number.parseFloat(styles.fontSize);
        delta *= Number.isFinite(lineHeight) ? lineHeight : fontSize;
      }
      if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= list.clientWidth;

      const previous = list.scrollLeft;
      const limit = list.scrollWidth - list.clientWidth;
      list.scrollLeft = Math.max(0, Math.min(limit, previous + delta));

      // На краях ленты вертикальная прокрутка страницы остаётся доступной.
      if (list.scrollLeft !== previous) event.preventDefault();
    };

    list.addEventListener('wheel', handleWheel, { passive: false });
    return () => list.removeEventListener('wheel', handleWheel);
  }, []);

  // На телефоне лента пунктов листается: активный пункт должен быть виден.
  useEffect(() => {
    // Только своя лента: scrollIntoView прокрутил бы ещё и родителей.
    const list = listRef.current;
    const active = list?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!list || !active || list.scrollWidth <= list.clientWidth) return;
    const delta = active.getBoundingClientRect().left - list.getBoundingClientRect().left;
    list.scrollLeft += delta - (list.clientWidth - active.offsetWidth) / 2;
  }, [section]);

  // Полоса сбоку: пункты стоят столбиком, и на низком окне их может быть больше, чем помещается.
  // Тогда лента прокручивается, а всплывающие подсказки выключаем (data-nav-overflow): прокрутка
  // срезала бы плашку. Подпись остаётся в aria-label — её читают с клавиатуры и скринридером.
  const [railOverflow, setRailOverflow] = useState(false);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || !navSide) { setRailOverflow(false); return undefined; }
    const check = () => setRailOverflow(list.scrollHeight > list.clientHeight + 1);
    if (typeof ResizeObserver === 'undefined') { check(); return undefined; }
    const ro = new ResizeObserver(check);
    ro.observe(list);
    // Высота списка может не измениться, а пунктов станет больше (счётчик, закреплённый инструмент).
    for (const item of Array.from(list.children)) ro.observe(item);
    check();
    return () => ro.disconnect();
  }, [navSide, navLabels, visibleTabs, navTools?.length]);

  // Активная пилюля нижнего меню перетекает к выбранному разделу: один общий элемент
  // под списком, который едет и меняет ширину вслед за пунктом (и при смене подписи).
  useLayoutEffect(() => {
    const nav = navRef.current;
    const ind = indRef.current;
    const list = listRef.current;
    if (!nav || !ind || !list) return undefined;
    let frame = 0;
    let first = ind.dataset.ready !== 'true';
    const place = () => {
      const active = list.querySelector<HTMLElement>('.nx-nav-item[aria-current="page"]');
      if (!active) { ind.style.opacity = '0'; return; }
      // Индикатор живёт внутри прокручиваемого списка и считается в координатах
      // его содержимого: при горизонтальной прокрутке (телефон) и вертикальной
      // (боковая полоса) он едет вместе с пунктом и не вылезает за капсулу.
      const lr = list.getBoundingClientRect();
      const ar = active.getBoundingClientRect();
      const x = ar.left - lr.left + list.scrollLeft;
      const y = ar.top - lr.top + list.scrollTop;
      if (first) {
        ind.style.transition = 'none';
        ind.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        ind.style.width = `${ar.width}px`;
        ind.style.height = `${ar.height}px`;
        ind.style.opacity = '1';
        ind.getBoundingClientRect();
        ind.style.transition = '';
        ind.dataset.ready = 'true';
        first = false;
        return;
      }
      ind.style.opacity = '1';
      ind.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      ind.style.width = `${ar.width}px`;
      ind.style.height = `${ar.height}px`;
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; place(); }); };
    const onResize = () => { if (first) place(); else schedule(); };
    place();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
    ro?.observe(list);
    for (const item of Array.from(list.children)) if (item !== ind) ro?.observe(item);
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frame);
      ro?.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [section, compact, visibleTabs, navTools, navSide, navLabels, pathname, account]);

  return (
    <nav
      ref={navRef}
      className="nx-nav"
      aria-label="Разделы"
      data-compact={compact ? 'true' : undefined}
      data-nav-overflow={railOverflow ? 'true' : undefined}
      data-drop={dropping ? 'true' : undefined}
      onDragOver={(e) => { if (onNavToolDrop && e.dataTransfer.types.includes(NAV_TOOL_DRAG)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setDropping(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false); }}
      onDrop={(e) => {
        setDropping(false);
        const id = e.dataTransfer.getData(NAV_TOOL_DRAG);
        if (id && onNavToolDrop) { e.preventDefault(); onNavToolDrop(id); }
      }}
    >
      <ul ref={listRef} className="nx-nav-list">
        <li ref={indRef} className="nx-nav-ind" aria-hidden="true" />
        {/* «Ещё» всегда последним: инструменты, закреплённые в меню, встают до него — это добивка к разделам,
            а «Ещё» закрывает список. Открытый сейчас раздел виден, даже если скрыт, — иначе не понять, где ты. */}
        {SECTIONS.filter((s) => s.id !== 'more' && (s.id === section || isTabVisible(visibleTabs, s.id))).map((s) => {
          // Инструмент, закреплённый в меню, подсвечивается сам: раздел («Ещё»), из которого он открыт,
          // иначе горел бы вместе с ним — два активных пункта сразу.
          const active = s.id === section && !(toolCurrent && section === 'more');
          const count = badges?.[s.id] || 0;
          return (
            <li key={s.id} data-section={s.id}>
              <Link
                to={active ? s.href : sectionDestination(account?.id, s.href)}
                className="nx-nav-item"
                title={compact ? s.label : undefined}
                aria-label={compact || navSide ? s.label : undefined}
                aria-current={active ? 'page' : undefined}
                // Правый клик — быстрые действия раздела (новая задача, письмо, быстрые чаты…), не заходя в него.
                onContextMenu={(e) => {
                  e.preventDefault();
                  // «Чаты» вне самих чатов — окно быстрого чата (повторно — закрывает); у остальных — быстрые действия.
                  if (s.id === 'chats' && section !== 'chats') { toggleChatFrame(); return; }
                  // Меню растёт от самого пункта (а не от курсора): в полосе у нижнего края курсор мог быть где угодно,
                  // и меню то уезжало под капсулу, то вставало не над той кнопкой, по которой щёлкнули.
                  setSectionMenu({ id: s.id, anchor: railAnchor(e.currentTarget, navSide) });
                }}
                onClick={(e) => {
                  // Повторное нажатие — только на самой странице раздела; из вложенной
                  // (настройки внутри «Ещё») пункт ведёт обратно в раздел.
                  if (!active || window.location.pathname !== s.href) return;
                  e.preventDefault();
                  onReselect?.();
                }}
              >
                <NavIcon id={s.id} />
                <span className="nx-nav-label">{s.label}</span>
                {/* Тревога важнее счётчика: её нужно разобрать, а не просто прочитать. */}
                {alerts?.[s.id] ? (
                  <span className="nx-count nx-nav-badge nx-nav-alert" role="img" aria-label={alerts[s.id]} title={alerts[s.id]}>!</span>
                ) : count > 0 ? (
                  <span className="nx-count nx-nav-badge" aria-label={`Непрочитанных: ${count}`}>
                    {count > 99 ? '99+' : count}
                  </span>
                ) : null}
              </Link>
            </li>
          );
        })}
        {(navTools || []).map((t) => {
          const active = !t.onToggle && pathname === t.href;
          return (
            <li key={`tool-${t.id}`} data-tool={t.id}>
              <Link
                to={t.href}
                className="nx-nav-item"
                title={compact ? t.label : undefined}
                aria-label={compact || navSide ? t.label : undefined}
                aria-current={active ? 'page' : undefined}
                aria-expanded={t.onToggle ? Boolean(t.expanded) : undefined}
                aria-controls={t.onToggle ? t.controls : undefined}
                data-no-route={t.onToggle ? '' : undefined}
                onClick={t.onToggle ? (e) => { e.preventDefault(); t.onToggle?.(); } : undefined}
                onContextMenu={(e) => { if (!onNavToolRemove) return; e.preventDefault(); setToolMenu({ id: t.id, anchor: railAnchor(e.currentTarget, navSide) }); }}
              >
                {/* Закреплённый инструмент выглядит как пункт раздела: тот же размер значка и цвет, без плитки
                    и приглушения. Цветную подложку оставляем только объёмным картинкам. */}
                {isImageIcon(t.icon) ? (
                  <span className="nx-nav-icon nx-nav-tool" data-image aria-hidden="true"><t.icon size={22} /></span>
                ) : (
                  <span className="nx-nav-icon" aria-hidden="true"><t.icon size={22} /></span>
                )}
                <span className="nx-nav-label">{t.label}</span>
                {t.count > 0 && (
                  <span className="nx-count nx-nav-badge" aria-label={`Ждут внимания: ${t.count}`}>{t.count > 99 ? '99+' : t.count}</span>
                )}
              </Link>
            </li>
          );
        })}
        {/* «Ещё» — всегда последним, после инструментов, добавленных в меню. */}
        {(() => {
          const more = SECTIONS.find((s) => s.id === 'more');
          if (!more) return null;
          const active = section === 'more' && !(toolCurrent && section === 'more');
          const count = badges?.more || 0;
          return (
            <li key="more" data-section="more">
              <Link
                to={more.href}
                className="nx-nav-item"
                title={compact ? more.label : undefined}
                aria-label={compact || navSide ? more.label : undefined}
                aria-current={active ? 'page' : undefined}
                onContextMenu={(e) => { e.preventDefault(); setSectionMenu({ id: 'more', anchor: railAnchor(e.currentTarget, navSide) }); }}
                onClick={(e) => { if (!active || window.location.pathname !== more.href) return; e.preventDefault(); onReselect?.(); }}
              >
                <NavIcon id="more" />
                <span className="nx-nav-label">{more.label}</span>
                {alerts?.more ? (
                  <span className="nx-count nx-nav-badge nx-nav-alert" role="img" aria-label={alerts.more} title={alerts.more}>!</span>
                ) : count > 0 ? (
                  <span className="nx-count nx-nav-badge" aria-label={`Непрочитанных: ${count}`}>{count > 99 ? '99+' : count}</span>
                ) : null}
              </Link>
            </li>
          );
        })()}
      </ul>
      {sectionMenu && <SectionMenu id={sectionMenu.id} current={section as SectionId | null} anchor={sectionMenu.anchor} onClose={() => setSectionMenu(null)} />}
      {toolMenu && (
        <Menu anchor={toolMenu.anchor} label="Инструмент в меню" onClose={() => setToolMenu(null)}>
          <MenuItem icon={<PinOff size={16} />} onSelect={() => { const id = toolMenu.id; setToolMenu(null); onNavToolRemove?.(id); }}>Убрать из меню</MenuItem>
        </Menu>
      )}
      {agent && (
        <button type="button" className="nx-agent-btn" onClick={agent.onToggle} aria-expanded={agent.open} aria-controls={agent.controls}
          aria-label="Агент" title={navSide ? undefined : 'Агент — чат с агентами Шара (Ctrl+A)'}>
          <CoreContour size={18} />
          <span>Агент</span>
          <kbd>Ctrl A</kbd>
        </button>
      )}
      {account && <AccountButton account={account} />}
    </nav>
  );
});

export default function AppShell({ section, children, badges, alerts, visibleTabs, navHidden, onReselect, account, navTools, onNavToolDrop, onNavToolRemove, side, agent }: AppShellProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const layout = useLayoutMode();
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    let stopPress: (() => void) | undefined;
    let alive = true;
    void import('@/shared/motion/pressBinder').then(({ startPressMotion }) => {
      if (alive) stopPress = startPressMotion(root);
    });
    return () => { alive = false; stopPress?.(); };
  }, []);
  // Настройка внешнего вида (Настройки → Внешний вид): читается синхронно, поэтому полоса
  // появляется сразу сбоку, без кадра «снизу». На телефоне её гасит media query в shell.css.
  const navSide = useNavSide((s) => s.side);
  // Подписи значков в полосе — вторая настройка (по умолчанию только значки, полоса узкая).
  const navLabels = useNavSide((s) => s.labels);
  useViewportSync(rootRef);
  // «Файлы» открываются мгновенно: пока человек в другом разделе, тихо прогреваем корень облака.
  const filesVisible = visibleTabs?.files !== false;
  useEffect(() => {
    if (!filesVisible) return undefined;
    const timer = window.setTimeout(() => {
      void import('@/features/files').then((m) => {
        m.prefetchFolder(null);
        void m.preloadFilesScreen();
      }).catch(() => undefined);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [filesVisible]);
  return (
    <div ref={rootRef} className="nx nx-app" data-layout={layout} data-nav-side={navSide ? 'true' : undefined} data-nav-labels={navSide && navLabels ? 'true' : undefined} data-nav-hidden={navHidden ? 'true' : undefined}>
      <main className="nx-app-main">{children}</main>
      <Nav section={section} badges={badges} alerts={alerts} visibleTabs={visibleTabs} onReselect={onReselect} account={account}
        navTools={navTools} onNavToolDrop={onNavToolDrop} onNavToolRemove={onNavToolRemove} agent={agent} navSide={navSide} navLabels={navLabels} />
      {side}
      {/* Внутри корня .nx — там живут токены, на которых держится Toast. */}
      <ToastContainer />
    </div>
  );
}
