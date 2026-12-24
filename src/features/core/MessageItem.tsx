import { memo, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowUpRight, Brain, Copy, CornerDownRight, FileText, Forward, Hourglass, Reply, RotateCw, ShieldCheck, Square, ThumbsDown, ThumbsUp, X } from 'lucide-react';
import { copyImage, CopyIcon } from '@/features/chat';
import { CoreMini } from '@/shared/ui/CoreIcon';
import { lazyComponent } from '@/shared/ui/lazy';
import { GenDots } from '@/features/studio';
import { formatTime } from '@/shared/ui/format';
import { Menu, MenuItem, type MenuAnchor } from '@/shared/ui/overlay';
import { showToast } from '@/shared/ui/Toast';
import { coreApi, type CoreMessage } from './api';
import { BrandMark } from './brands';
import { Chain, EFFORT_LABEL, formatBytes, formatTokens, MarkdownText, modelLabel, workParts } from './parts';

const ImageViewer = lazyComponent(() => import('@/shared/ui/ImageViewer'));
const IMAGE_PHASE = 'Создаёт изображение';

export interface MessageHandlers {
  reply: (message: CoreMessage) => void;
  answer: (message: CoreMessage, value: string) => void;
  cancel: (message: CoreMessage) => Promise<void>;
  retry: (message: CoreMessage) => void;
  jump: (id: string) => void;
  /** Переслать текст в чат Шара (меню по правой кнопке). */
  forward: (message: CoreMessage) => void;
}

/** Под ответом — коротко: время и сколько токенов; подробности — в подсказке и статистике чата. */
function workBrief(work: CoreMessage['props']['work']): string {
  if (!work) return '';
  const s = Math.round((work.duration_ms || 0) / 1000);
  const tokens = (work.input_tokens || 0) + (work.output_tokens || 0);
  return [s ? (s >= 60 ? `${Math.floor(s / 60)} мин ${s % 60} с` : `${s} с`) : '', tokens ? `${formatTokens(tokens)} токенов` : ''].filter(Boolean).join(' · ');
}

const isImage = (type: string, name: string) => type.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg)$/i.test(name);

function Attachments({ files }: { files: NonNullable<CoreMessage['props']['attachments']> }) {
  const [viewer, setViewer] = useState<number | null>(null);
  const images = files.filter((file) => isImage(file.type, file.name));
  return (
    <div className="ncore-atts">
      {files.map((file) => (isImage(file.type, file.name) ? (
        // Картинка (своя или нарисованная агентом) — просмотр на весь экран, как в чатах, со всеми картинками ответа.
        <a key={file.key || file.url} className="ncore-att-image" href={file.url} title={file.name}
          onClick={(e) => { if (e.ctrlKey || e.metaKey || e.button !== 0) return; e.preventDefault(); setViewer(images.indexOf(file)); }}>
          <img src={file.url} alt={file.name} loading="lazy" decoding="async" />
        </a>
      ) : (
        <a key={file.key || file.url} className="ncore-att" href={file.url} target="_blank" rel="noreferrer noopener" title={file.name}>
          <FileText size={16} aria-hidden="true" />
          <span className="ncore-att-name">{file.name}</span>
          <span className="ncore-att-size">{formatBytes(file.size)}</span>
        </a>
      )))}
      {viewer !== null && (
        <ImageViewer items={images.map((file) => ({ url: file.url, name: file.name }))} start={viewer} onClose={() => setViewer(null)} />
      )}
    </div>
  );
}

/** «Думает… 12 с» — секунды идут сами, пока агент работает. Отсчёт от возраста сообщения, который посчитал сервер:
 *  часы телефона или компьютера могут спешить на 5–10 секунд, и по createdAt таймер прыгал вперёд. */
function Elapsed({ since, ageSeconds }: { since: string; ageSeconds?: number }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const mounted = Date.now();
    const base = ageSeconds ?? Math.max(0, (mounted - new Date(since).getTime()) / 1000);
    const calc = () => setSeconds(Math.max(0, Math.floor(base + (Date.now() - mounted) / 1000)));
    calc();
    const t = window.setInterval(calc, 1000);
    return () => window.clearInterval(t);
  }, [since, ageSeconds]);
  return <>{seconds >= 60 ? `${Math.floor(seconds / 60)} мин ${seconds % 60} с` : `${seconds} с`}</>;
}

/** Когда обновится окно лимита. Момент сброса — из события провайдера (resets_at); у старых сообщений его нет —
 *  считаем от времени самого сообщения, а не от «сейчас» (иначе старая карточка «уезжала» вперёд при каждом показе). */
function resetMoment(limit: NonNullable<CoreMessage['props']['rateLimit']>, sentAt: string): number {
  if (limit.resets_at) return limit.resets_at * 1000;
  if (limit.wait_seconds) return new Date(sentAt).getTime() + limit.wait_seconds * 1000;
  return 0;
}

function rateLimitText(limit: NonNullable<CoreMessage['props']['rateLimit']>, sentAt: string) {
  const who = limit.provider ? `Лимит ${limit.provider}` : 'Лимит подписки';
  const at = resetMoment(limit, sentAt);
  if (at && at <= Date.now()) return `${who}: окно с тех пор обновилось`;
  const sameDay = at && new Date(at).toDateString() === new Date().toDateString();
  const until = at ? new Date(at).toLocaleString('ru-RU', { hour: '2-digit', minute: '2-digit', ...(sameDay ? {} : { day: 'numeric', month: 'short' }) }) : '';
  const used = limit.used_percent ?? 100;
  // Окно почти выбрано, но ещё не кончилось — это предупреждение, а не отказ.
  if (used < 100 && !/reject|block|exceed/i.test(limit.status || '')) {
    return `${who}: израсходовано ${used}%${limit.detail ? ` (${limit.detail})` : ''}${until ? ` — обновится в ${until}` : ''}`;
  }
  return `${who} исчерпан${limit.detail ? `: ${limit.detail}` : ''}${until ? ` — снова можно в ${until}` : ''}`;
}

/** Агент просит разрешения (режим «Спрашивать важное» / «Спрашивать всегда»): без «Разрешить» сервер действие не пустит. */
function PermissionCard({ message, onAnswer }: { message: CoreMessage; onAnswer: (value: string) => void }) {
  const ask = message.props.ask!;
  const answered = message.props.answered;
  return (
    <div className="ncore-permit" data-state={answered ? (answered.startsWith('Разреш') ? 'allowed' : 'denied') : 'pending'} role="group" aria-label="Разрешение агенту">
      <span className="ncore-permit-icon" aria-hidden="true"><ShieldCheck size={18} /></span>
      <div className="ncore-permit-body">
        <b>{answered ? (answered.startsWith('Разреш') ? 'Разрешено' : 'Запрещено') : 'Агент просит разрешения'}</b>
        <p>{ask.question}</p>
      </div>
      {!answered && (
        <div className="ncore-permit-actions">
          <button type="button" className="ncore-action" onClick={() => onAnswer('Запретить')}>Запретить</button>
          <button type="button" className="ncore-action" data-primary="" onClick={() => onAnswer('Разрешить')}>Разрешить</button>
        </div>
      )}
    </div>
  );
}

/** Пересланное из чатов у своего сообщения: кто, когда, что — то, что видит агент. */
function Forwarded({ items }: { items: NonNullable<CoreMessage['props']['forwarded']> }) {
  return (
    <details className="ncore-fwd">
      <summary><Forward size={12} aria-hidden="true" /> Переслано агенту: {items.length}</summary>
      {items.map((item, i) => (
        <p key={i}><b>{item.author}</b> <time>{item.at}</time><br />{item.text}{item.files.length ? ` [${item.files.join(', ')}]` : ''}</p>
      ))}
    </details>
  );
}

function AskButtons({ message, onAnswer }: { message: CoreMessage; onAnswer: (value: string) => void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const actions = message.props.actions ?? [];
  if (message.props.ask?.kind === 'permission') return <PermissionCard message={message} onAnswer={onAnswer} />;
  if (message.props.answered) {
    return <p className="ncore-answered"><CornerDownRight size={12} aria-hidden="true" /> Ответ: {message.props.answered}</p>;
  }
  if (message.props.ask?.kind === 'multi') {
    return (
      <div className="ncore-actions">
        {actions.map((a) => {
          const on = picked.includes(a.value);
          return (
            <button key={a.value} type="button" className="ncore-action" aria-pressed={on}
              onClick={() => setPicked((cur) => (on ? cur.filter((v) => v !== a.value) : [...cur, a.value]))}>{a.label}</button>
          );
        })}
        <button type="button" className="ncore-action" data-primary="" disabled={!picked.length} onClick={() => onAnswer(picked.join(', '))}>Отправить выбранное</button>
      </div>
    );
  }
  return (
    <div className="ncore-actions">
      {actions.map((a) => <button key={a.value} type="button" className="ncore-action" onClick={() => onAnswer(a.value)}><span>{a.label}</span><ArrowUpRight size={14} aria-hidden="true" /></button>)}
    </div>
  );
}

/**
 * Сообщение «Ядра». Свои — пузырём справа, как в чатах Шара. Ответ агента — слева: над ним цепочка шагов
 * (что делал), в пузыре — ответ, под ним — ход работы, ход мысли, вопрос с кнопками. Пока агент работает,
 * сверху видны этап, время и остановка; цепочка растёт на глазах.
 */
export const MessageItem = memo(function MessageItem({ message, quote, h }: {
  message: CoreMessage;
  /** Цитата нужна, только когда исходное сообщение стоит не прямо над ответом. */
  quote: boolean;
  h: MessageHandlers;
}) {
  const p = message.props;
  const mine = message.role === 'user';
  const working = message.role === 'agent' && (message.status === 'working' || message.status === 'queued');
  const imageSteps = p.steps?.filter((step) => step.name === 'image_gen') ?? [];
  const drawing = message.role === 'agent' && message.status === 'working' && p.provider === 'codex'
    && !p.attachments?.some((file) => isImage(file.type, file.name))
    && (imageSteps.length ? imageSteps.some((step) => step.ms === undefined && !step.output) : p.imageRequested);
  const phase = drawing ? IMAGE_PHASE : message.status === 'queued' ? 'Ждёт подключения'
    : p.phase ? p.phase.charAt(0).toUpperCase() + p.phase.slice(1) : 'Думает';
  const failed = message.status === 'failed' || p.failed;
  const [stopping, setStopping] = useState(false);
  const stop = async () => {
    setStopping(true);
    try { await h.cancel(message); } finally { setStopping(false); }
  };
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.body);
      window.clearTimeout(copyTimer.current);
      setCopied(true);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
      showToast('Не удалось скопировать текст', 'error');
    }
  };
  const copyButton = !!message.body && (
    <button type="button" className="ncore-copy" onClick={copy} aria-label="Копировать" title={copied ? undefined : 'Копировать текст'}>
      <Copy size={13} aria-hidden="true" />
    </button>
  );
  const copyStatus = copied && <span className="ncore-copied" role="status">Скопировано</span>;
  const stats = workParts(p.work);
  const [menu, setMenu] = useState<{ anchor: MenuAnchor; image?: string } | null>(null);
  // Оценка ответа: 👍 сразу, 👎 — с вопросом «что не так» (агент запомнит причину). Ответ сервера приходит событием core_message.
  const [why, setWhy] = useState<string | null>(null);
  const [ratingPending, setRatingPending] = useState(false);
  const rate = async (rating: -1 | 0 | 1, reason = '') => {
    if (ratingPending) return;
    setRatingPending(true);
    try {
      await coreApi.feedback(message.id, rating, reason);
      setWhy(null);
      if (rating === -1) showToast('Запомнили — учтём', 'success');
    } catch {
      showToast('Не удалось сохранить оценку. Попробуйте ещё раз', 'error');
    } finally { setRatingPending(false); }
  };
  const onContextMenu = (e: React.MouseEvent) => {
    if (message.local || working) return;
    const image = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>('.ncore-att-image')?.href : undefined;
    // У выделенного текста оставляем меню браузера.
    if (!image && window.getSelection()?.toString()) return;
    e.preventDefault();
    setMenu({ anchor: { x: e.clientX, y: e.clientY }, image });
  };

  if (message.role === 'system') {
    return <div className="ncore-system" data-msg-id={message.id}>{message.body}</div>;
  }

  return (
    <div className="ncore-row" data-mine={mine || undefined} data-msg-id={message.id} data-status={message.local || message.status} onContextMenu={onContextMenu}>
      {menu && (
        <Menu anchor={menu.anchor} onClose={() => setMenu(null)} label="Действия с сообщением" compact>
          {menu.image && <MenuItem icon={<CopyIcon size={16} />} onSelect={() => { void copyImage(menu.image!); setMenu(null); }}>Копировать картинку</MenuItem>}
          {!!message.body && <MenuItem icon={<Forward size={15} />} onSelect={() => { setMenu(null); h.forward(message); }}>Переслать в чат</MenuItem>}
          {!!message.body && <MenuItem icon={<Copy size={15} />} onSelect={() => { setMenu(null); void copy(); }}>Копировать текст</MenuItem>}
          <MenuItem icon={<Reply size={15} />} onSelect={() => { setMenu(null); h.reply(message); }}>Ответить</MenuItem>
        </Menu>
      )}
      {!mine && (
        <span className="ncore-agent-avatar" aria-hidden="true">{p.provider ? <BrandMark id={p.provider} size={18} /> : <CoreMini size={18} />}</span>
      )}
      <div className="ncore-col">
        {!mine && (
          <div className="ncore-head">
            <b>{message.actor || 'Агент'}</b>
            {p.model && <span className="ncore-chip">{modelLabel(p.model)}</span>}
            {p.effort && p.effort !== 'medium' && <span className="ncore-chip">{EFFORT_LABEL[p.effort] || p.effort}</span>}
            <time title={new Date(message.createdAt).toLocaleString('ru-RU')}>{formatTime(message.createdAt)}</time>
          </div>
        )}
        {working && (
          <div className="ncore-live">
            <img className="ncore-live-spinner" src="/shar-agent-pulse.svg" alt="" aria-hidden="true" draggable={false} />
            <span className="ncore-live-phase" role="status">
              <span key={stopping ? 'stop' : phase}>{stopping ? 'Останавливаю…' : phase}</span>
            </span>
            <time className="ncore-live-time" aria-hidden="true"><Elapsed since={message.createdAt} ageSeconds={message.ageSeconds} /></time>
            <button type="button" className="ncore-stop" disabled={stopping} aria-busy={stopping} onClick={stop} title="Остановить ответ агента" aria-label="Остановить ответ агента">
              <Square size={10} aria-hidden="true" /> Остановить
            </button>
          </div>
        )}
        {!!p.steps?.length && <Chain steps={p.steps} live={working} durationMs={p.work?.duration_ms} body={message.body} />}
        {message.status === 'cancelled' && <p className="ncore-note"><X size={12} aria-hidden="true" /> Остановлено</p>}
        {(drawing || message.body || p.attachments?.length || (quote && p.replyTo)) && (
          <div className="ncore-bubble" data-failed={failed || undefined} data-streaming={(working && !drawing && !!message.body) || undefined}>
            {quote && p.replyTo && (
              <button type="button" className="ncore-quote" onClick={() => h.jump(p.replyTo!.id)} title="Показать исходное сообщение">
                <CornerDownRight size={11} aria-hidden="true" />
                <b>{p.replyTo.actor || 'Вы'}</b>
                <span>{p.replyTo.text}</span>
              </button>
            )}
            {failed && <span className="ncore-failed-title"><AlertTriangle size={13} aria-hidden="true" /> Ответ не получен</span>}
            {message.body && (mine ? <div className="ncore-text">{message.body}</div>
              : <MarkdownText text={message.body} streaming={working} />)}
            {drawing && <GenDots chat label={IMAGE_PHASE} />}
            {!!p.attachments?.length && <Attachments files={p.attachments} />}
          </div>
        )}
        {mine && !!p.forwarded?.length && <Forwarded items={p.forwarded} />}
        {mine && (
          <div className="ncore-meta">
            {message.local === 'sending' && <span>отправляется…</span>}
            {message.local === 'failed' && (
              <button type="button" className="ncore-retry" onClick={() => h.retry(message)}><RotateCw size={11} aria-hidden="true" /> не отправлено — повторить</button>
            )}
            {!message.local && (
              <span className="ncore-tools">
                {copyStatus}
                {copyButton}
                {!!message.body && <button type="button" onClick={() => h.forward(message)} aria-label="Переслать в чат" title="Переслать в чат Шара"><Forward size={13} aria-hidden="true" /></button>}
                <button type="button" onClick={() => h.reply(message)} aria-label="Ответить" title="Ответить на это сообщение"><Reply size={13} aria-hidden="true" /></button>
              </span>
            )}
            {!message.local && <time>{formatTime(message.createdAt)}</time>}
          </div>
        )}
        {p.rateLimit && <p className="ncore-limit" role="status"><Hourglass size={12} aria-hidden="true" /> {rateLimitText(p.rateLimit, message.createdAt)}</p>}
        {!!p.actions?.length && !working && p.ask?.kind !== 'permission' && !p.answered && (
          <section className="ncore-choice" aria-label="Варианты ответа агенту">
            <span className="ncore-choice-label">Выберите ответ</span>
            {!!p.ask?.question && <p className="ncore-ask">{p.ask.question}</p>}
            <AskButtons message={message} onAnswer={(value) => h.answer(message, value)} />
          </section>
        )}
        {!!p.ask?.question && p.ask.kind !== 'permission' && !working && !p.actions?.length && !p.answered && <p className="ncore-ask">{p.ask.question}</p>}
        {!!p.actions?.length && !working && (p.ask?.kind === 'permission' || !!p.answered) && <AskButtons message={message} onAnswer={(value) => h.answer(message, value)} />}
        {!!p.reasoning?.length && (
          <details className="ncore-reasoning">
            <summary><Brain size={12} aria-hidden="true" /> Ход мысли</summary>
            {p.reasoning.map((text, i) => <p key={i}>{text}</p>)}
          </details>
        )}
        {!mine && !message.local && !working && (
          <div className="ncore-tools">
            {copyButton}
            {!!message.body && <button type="button" onClick={() => h.forward(message)} aria-label="Переслать в чат" title="Переслать в чат Шара"><Forward size={13} aria-hidden="true" /></button>}
            <button type="button" onClick={() => h.reply(message)} aria-label="Ответить" title="Ответить на это сообщение"><Reply size={13} aria-hidden="true" /></button>
            {!failed && <>
              <button type="button" className="ncore-rate" disabled={ratingPending} aria-pressed={p.feedback?.rating === 1} onClick={() => void rate(p.feedback?.rating === 1 ? 0 : 1)} aria-label="Хороший ответ" title="Хороший ответ — агент запомнит"><ThumbsUp size={13} aria-hidden="true" /></button>
              <button type="button" className="ncore-rate" data-bad="" disabled={ratingPending} aria-pressed={p.feedback?.rating === -1} aria-expanded={why !== null} onClick={() => { if (p.feedback?.rating === -1) void rate(0); else setWhy(why === null ? p.feedback?.reason || '' : null); }} aria-label="Плохой ответ" title="Не так — расскажите, и агент не повторит"><ThumbsDown size={13} aria-hidden="true" /></button>
            </>}
            {copyStatus || (stats.length > 0 && <span className="ncore-tools-meta" title={stats.join(' · ')}>{workBrief(p.work)}</span>)}
          </div>
        )}
        {why !== null && (
          <form className="ncore-why" aria-busy={ratingPending} onSubmit={(e) => { e.preventDefault(); void rate(-1, why.trim()); }}>
            <input className="nx-field" value={why} readOnly={ratingPending} autoFocus maxLength={300} placeholder="Что было не так? Агент запомнит" aria-label="Что было не так" onChange={(e) => setWhy(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape' && !ratingPending) setWhy(null); }} />
            <div className="ncore-why-actions">
              <button type="submit" className="nx-primary" disabled={ratingPending}>{ratingPending ? 'Сохраняю…' : 'Запомнить'}</button>
              <button type="button" className="nx-ghost" disabled={ratingPending} onClick={() => void rate(-1)}>Без причины</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
});
