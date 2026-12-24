import { Component, memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, CornerUpLeft, Forward, Globe } from 'lucide-react';
import type { Message, MessageReactions, User } from '@/shared/types/chat';
import LinkPreview from '@/features/chat/bubbles/LinkPreview';
import StickerBubble from '@/features/chat/bubbles/StickerBubble';
import VoiceMessagePlayer from '@/features/chat/bubbles/VoiceMessagePlayer';
import PollBubble, { type PollData } from '@/features/chat/polls/PollBubble';
import { LeadCard, type LeadCardData } from '@/features/leads';
import { SocialCard, type SocialCardData } from '@/features/social';
import { getAppleEmojiUrl } from '@/shared/emoji/appleEmoji';
import { renderTextWithEmoji } from '@/shared/emoji/emojiText';
import { Avatar } from '@/shared/ui/Avatar';
import { dayKey, formatTime, tintFor } from '@/shared/ui/format';
import { previewText, type Msg } from '../store';
import { animateReactions, measureReactions, motion, takeSendOrigin, type ReactionLayout } from '../motion/chatMotion';
import {
  CallLine, classify, FileCard, firstUrl, Media, MeetingInviteCard, meetingInviteOf, NoticeCard, notificationInfo, readerName,
  RichText, SharedItemCard,
} from './content';

/**
 * Одно сообщение ленты — перенос строки из ChatTimelineV3.
 *
 * Жесты (долгое нажатие, правый клик, свайпы) ловит лента на уровне
 * контейнера — по data-msg-id, — поэтому у строки нет своих слушателей,
 * кроме кнопок реакций и ответа.
 */

export interface RowCtx {
  myId: string;
  users: Record<string, User>;
  usersMap: Map<string, User>;
  isGroup: boolean;
  notificationsChat: boolean;
  mobile: boolean;
  columnWidth: number;
  query: string;
  onReply: (m: Message) => void;
  onReact: (m: Message, emoji: string) => void;
  onVote: (messageId: string, optionId: string) => void;
  onVoiceListened: (messageId: string) => void;
  onOpenImage: (url: string, all: string[]) => void;
  onJump: (messageId: string) => void;
  onAvatar?: (userId: string) => void;
  /** Режим выделения: отмеченные сообщения (null — режим выключен). */
  selected: Set<string> | null;
}

function Tail() {
  return (
    <svg className="cxn-tail" viewBox="0 0 54 43" aria-hidden="true">
      <path d="M0 0.499267L34.6094 0C33.0121 21.1337 48.9046 36.6954 53.6988 41.6932C27.9965 45.1995 3.95473 26.7565 0 0.499267Z" />
    </svg>
  );
}

type ReactionEntry = [emoji: string, ids: Array<string | number>];
type TipState = { anchor: DOMRect; entries: ReactionEntry[]; action?: string; closing?: boolean };

/**
 * Кто поставил реакцию — своя всплывашка вместо системной подсказки: эмодзи, число и люди с аватарками
 * («Вы» — первым). Рисуется поверх окна (портал), над пилюлей; не влезает сверху — под ней, у краёв окна
 * прижимается внутрь. Только мышь: на телефоне долгое нажатие уже занято меню сообщения.
 */
function ReactionTip({ anchor, entries, action, closing, ctx }: TipState & { ctx: RowCtx }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const left = Math.min(Math.max(8, anchor.left + anchor.width / 2 - width / 2), window.innerWidth - width - 8);
    const above = anchor.top - height - 6;
    setPos({ left, top: above >= 8 ? above : anchor.bottom + 6 });
  }, [anchor]);
  return createPortal(
    <div ref={ref} className="cxm-rtip" role="tooltip" data-closing={closing} style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: 0 }}>
      {entries.map(([emoji, ids]) => {
        const sorted = [...ids.map(String)].sort((a, b) => Number(b === ctx.myId) - Number(a === ctx.myId));
        return (
          <div key={emoji} className="cxm-rtip-group">
            <div className="cxm-rtip-head">
              <img src={getAppleEmojiUrl(emoji)} alt={emoji} draggable={false} />
              <span>{ids.length}</span>
              {action && <span className="cxm-rtip-action">{action}</span>}
            </div>
            {sorted.slice(0, 12).map((id) => {
              const u = ctx.users[id];
              const name = id === ctx.myId ? 'Вы' : readerName(u, 'Сотрудник');
              return (
                <div key={id} className="cxm-rtip-person">
                  <Avatar name={readerName(u, name)} seed={id} src={u?.avatar} person size={22} />
                  <span>{name}</span>
                </div>
              );
            })}
            {sorted.length > 12 && <div className="cxm-rtip-more">и ещё {sorted.length - 12}</div>}
          </div>
        );
      })}
    </div>,
    document.querySelector<HTMLElement>('.nx') || document.body,
  );
}

function Reactions({ m, ctx }: { m: Message; ctx: RowCtx }) {
  const [tip, setTip] = useState<TipState | null>(null);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const entries = Object.entries(m.metadata?.reactions || {}).filter(([, ids]) => Array.isArray(ids) && ids.length) as ReactionEntry[];
  useLayoutEffect(() => {
    window.clearTimeout(timer.current);
    setTip(null);
  }, [m.metadata?.reactions]);
  if (!entries.length) return null;
  const shown = entries.slice(0, 3);
  // Небольшая задержка — список не мелькает, когда мышь просто проходит над лентой.
  const dismiss = () => { window.clearTimeout(timer.current); setTip(null); };
  const hover = (list: ReactionEntry[], action?: string) => ({
    onPointerEnter: (e: React.PointerEvent<HTMLElement>) => {
      if (e.pointerType !== 'mouse') return;
      const anchor = e.currentTarget.getBoundingClientRect();
      window.clearTimeout(timer.current);
      if (tip) setTip({ anchor, entries: list, action });
      else timer.current = window.setTimeout(() => setTip({ anchor, entries: list, action }), 250);
    },
    onPointerLeave: () => {
      window.clearTimeout(timer.current);
      if (!tip || !motion.canMove()) { setTip(null); return; }
      // Можно пересечь зазор между соседними реакциями без повторного ожидания.
      setTip({ ...tip, closing: true });
      timer.current = window.setTimeout(() => setTip(null), 240);
    },
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      if (!e.currentTarget.matches(':focus-visible')) return;
      window.clearTimeout(timer.current);
      setTip({ anchor: e.currentTarget.getBoundingClientRect(), entries: list, action });
    },
    onBlur: dismiss,
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (tip && e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); dismiss(); }
    },
  });
  return (
    <div className="cxm-reactions" onClick={(e) => e.stopPropagation()}>
      {tip && <ReactionTip {...tip} ctx={ctx} />}
      {shown.map(([emoji, ids]) => {
        const mine = ids.map(String).includes(ctx.myId);
        const people = ids.map((id) => ctx.users[String(id)]).filter(Boolean) as User[];
        return (
          <button
            key={emoji}
            type="button"
            className="cxm-reaction"
            data-reaction={emoji}
            data-mine={mine ? 'true' : undefined}
            aria-label={`${emoji}: ${ids.length}${mine ? ', вы тоже' : ''}`}
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            aria-pressed={mine}
            onClick={() => { dismiss(); ctx.onReact(m, emoji); }}
            {...hover([[emoji, ids]], mine ? 'Снять реакцию' : 'Добавить реакцию')}
          >
            <span className="cxm-reaction-people">
              {people.slice(0, 3).map((u) => (
                <Avatar key={u.id} name={readerName(u)} seed={String(u.id)} src={u.avatar} person size={16} />
              ))}
            </span>
            <img className="cxm-reaction-emoji" src={getAppleEmojiUrl(emoji)} alt="" draggable={false} />
            {ids.length > 1 && <span className="cxm-reaction-count">{ids.length}</span>}
          </button>
        );
      })}
      {entries.length > 3 && <span className="cxm-reaction cxm-reaction-more" {...hover(entries.slice(3))}>+{entries.length - 3}</span>}
    </div>
  );
}

type LineProps = { reactions?: MessageReactions; children: ReactNode };

// Снимаем реальный размер до перестановки времени и реакций. Так же работает
// для изменений с другого устройства, где локального клика не было.
class MessageLine extends Component<LineProps, object, ReactionLayout | null> {
  private line: HTMLDivElement | null = null;
  private attach = (el: HTMLDivElement | null) => { this.line = el; };

  getSnapshotBeforeUpdate(prev: LineProps) {
    if (!this.line || prev.reactions === this.props.reactions || !motion.canMove()) return null;
    return measureReactions(this.line, prev.reactions, this.props.reactions);
  }

  componentDidUpdate(prev: LineProps, _state: object, layout: ReactionLayout | null) {
    const row = this.line?.parentElement;
    if (!row || prev.reactions === this.props.reactions) return;
    animateReactions(row, prev.reactions, this.props.reactions, layout);
  }

  render() {
    return <div ref={this.attach} className="cxm-line">{this.props.children}</div>;
  }
}

export function sameSender(m: Msg, other?: Msg) {
  return Boolean(other && String(other.authorId) === String(m.authorId)
    && !m.isSystemMessage && !other.isSystemMessage
    && m.notificationType?.toLowerCase() !== 'call' && other.notificationType?.toLowerCase() !== 'call'
    && Math.abs(Date.parse(other.createdAt) - Date.parse(m.createdAt)) < 5 * 60_000
    && dayKey(other.createdAt) === dayKey(m.createdAt));
}

export function SenderAvatar({ m, ctx }: { m: Msg; ctx: RowCtx }) {
  if (String(m.authorId).startsWith('integration:')) {
    return (
      <span className="nx-avatar cxm-system-avatar" data-kind="integration" style={{ '--size': '28px' } as CSSProperties} title={m.authorName || undefined}>
        <Globe size={14} aria-hidden="true" />
      </span>
    );
  }
  const author = ctx.users[String(m.authorId)];
  return (
    <button
      type="button"
      className="cxm-avatar-btn"
      disabled={!ctx.onAvatar || !ctx.isGroup}
      onClick={(e) => { e.stopPropagation(); if (author) ctx.onAvatar?.(String(author.id)); }}
      aria-label={author ? `Профиль: ${readerName(author)}` : undefined}
    >
      <Avatar name={readerName(author, m.authorName)} seed={String(author?.id || m.authorId)} src={author?.avatar} person size={28} />
    </button>
  );
}

export const MessageRow = memo(function MessageRow({
  m, prev, next, reply, enter, ctx, searchCurrent, sharedAvatar,
}: {
  m: Msg; prev?: Msg; next?: Msg; reply?: Message; enter: boolean; ctx: RowCtx;
  searchCurrent?: boolean; sharedAvatar?: boolean;
}) {
  const md = (m.metadata || {}) as Record<string, unknown>;
  const isCall = String(m.notificationType || '').toLowerCase() === 'call';
  const bubbleRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const metaRef = useRef<HTMLSpanElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  // Отправку запускаем после привязки ленты к низу, перед первым кадром.
  // StrictMode отменяет пробный кадр, поэтому точка старта не теряется.
  useLayoutEffect(() => {
    if (!enter || !motion.canMove()) return;
    const row = rowRef.current;
    const bubble = bubbleRef.current;
    const text = textRef.current;
    if (!row || !bubble || !text || row.dataset.motionEnter !== 'true') return undefined;
    const visibility = bubble.style.visibility;
    bubble.style.visibility = 'hidden';
    let stop: (() => void) | undefined;
    const frame = requestAnimationFrame(() => {
      bubble.style.visibility = visibility;
      const mine = row.dataset.mine === 'true';
      const from = mine ? takeSendOrigin(String(m.chatId)) : null;
      stop = motion.enter(bubble, { mine, from, content: text, meta: metaRef.current, radius: 18 });
    });
    return () => {
      cancelAnimationFrame(frame);
      bubble.style.visibility = visibility;
      stop?.();
    };
  }, [enter, m.chatId]);
  if (isCall) {
    return (
      <div className="cxm-row cxm-row-center" data-msg-id={m.id} data-enter={enter ? 'center' : undefined}>
        <CallLine m={m} />
      </div>
    );
  }

  const meeting = meetingInviteOf(md);
  const notificationsView = ctx.notificationsChat || Boolean(m.isSystemMessage);
  // Приглашение на звонок в «Уведомлениях» — полноценная карточка с кнопкой
  // «Присоединиться», а не NoticeCard поверх неё (раньше рисовалось дважды).
  const notification = notificationsView && !meeting;
  const mine = String(m.authorId) === ctx.myId && !notificationsView;
  const author = ctx.users[String(m.authorId)];
  const p = classify(m);
  // Карточка из внешней системы (заявка с сайта, сообщение из соцсети): автор — источник `integration:*`, а не сотрудник.
  const cardKind = (md.card as { kind?: string } | undefined)?.kind;
  const card = cardKind === 'lead' || cardKind === 'social' ? md.card as Record<string, unknown> : null;
  const integration = String(m.authorId).startsWith('integration:');
  const groupedPrev = sameSender(m, prev);
  const groupedNext = sameSender(m, next);
  const last = !groupedNext;
  const time = formatTime(m.createdAt);

  // Автор уведомления: живой человек, если он есть и это не я; иначе — «Система».
  const n = notification ? notificationInfo(m) : null;
  const actor = n?.fromUserId ? ctx.users[n.fromUserId] : n?.fromUserName
    ? Object.values(ctx.users).find((u) => u.name === n.fromUserName || u.username === n.fromUserName)
    : author;
  const fromSystem = notification && (!actor || String(actor.id) === ctx.myId);
  const senderName = readerName(author, m.authorName || '');
  // В личном чате аватарка у каждого сообщения ничего не говорит — собеседник один; колонка только в группах
  // (и у карточек интеграций — им нужна их иконка).
  const avatarCol = !mine && !notification && (ctx.isGroup || integration);
  const showName = ctx.isGroup && !mine && !notification && !groupedPrev && !card;

  // У уведомлений fromUserName — автор события (его показывает сама карточка), а не пересылка.
  const forwardedFrom = notification ? '' : String(md.source || '') === 'manager'
    ? 'Менеджерская программа'
    : String(m.forwardedFromUsername || md.forwardedFromUsername || md.fromUserName
      || readerName(ctx.users[String(m.forwardedFromUserId || md.forwardedFromUserId || '')]) || '').trim();

  const textColor = mine ? 'var(--on-accent)' : 'var(--text-main)';
  const companion = p.hasText || p.files.length > 0;
  const avail = ctx.columnWidth > 0 ? Math.max(140, ctx.columnWidth - 88) : 480;
  const mediaW = Math.min(companion ? (ctx.mobile ? 260 : 290) : (ctx.mobile ? 320 : 480), avail);
  const albumH = ctx.mobile ? 360 : 420;
  // Альбом с подписью — шире одиночного фото: ширину пузыря теперь задаёт он (см. .cxm-bubble:has(.cxm-album)).
  const albumW = Math.min(companion ? (ctx.mobile ? 260 : 340) : (ctx.mobile ? 320 : 480), avail);
  // Вертикальные снимки не выше этого — иначе одно фото занимало полэкрана (как в Telegram).
  const singleH = ctx.mobile ? 360 : 400;
  const hasReactions = Object.values(m.metadata?.reactions || {}).some((ids) => Array.isArray(ids) && ids.length);
  const bubbleless = p.emojiCount > 0 || Boolean(p.sticker);
  const tail = last && !notification && !bubbleless && !p.mediaOnly && !p.voiceOnly && !card && !meeting;
  const url = p.hasText && !p.images.length && !bubbleless && !notification && !meeting ? firstUrl(m.content) : null;
  // Появление «каплей» — только для обычных текстовых пузырей; карточки, фото, стикеры и уведомления
  // остаются на прежней лёгкой CSS-анимации.
  const motionEligible = !notification && !card && !meeting && !bubbleless && !p.mediaOnly && !p.voiceOnly && p.hasText
    && !p.images.length && !p.videos.length && !p.audios.length && !p.voice.length && !p.files.length && !p.poll
    && !url && !m.replyToId && !m.isDeleted && !forwardedFrom;

  // Время живёт в пузыре. Без реакций — справа в последней строке текста
  // (распорка в конце текста не даёт строке заехать под время); с реакциями —
  // опускается на их строку: реакции слева, время справа.
  const inBubbleReactions = hasReactions && !p.mediaOnly && !bubbleless;
  const meta = (
    <span ref={metaRef} className="cxm-meta">
      {m.isEdited && !m.isDeleted && <span>изм.</span>}
      <time dateTime={m.createdAt}>{time}</time>
    </span>
  );
  const textLast = p.hasText && !url && !p.poll && !p.voice.length && !p.files.length
    && !(md.isSharedItem && md.sharedFileUrl) && !meeting && !n?.action;
  const inlineMeta = !notification && !inBubbleReactions && textLast;

  let body;
  if (card) {
    body = (
      <>
        {cardKind === 'lead'
          ? <LeadCard card={card as unknown as LeadCardData} time={time} createdAt={m.createdAt} />
          : <SocialCard card={card as unknown as SocialCardData} time={time} createdAt={m.createdAt} />}
        {inBubbleReactions && <div className="cxm-foot"><Reactions m={m} ctx={ctx} /></div>}
      </>
    );
  } else if (p.mediaOnly) {
    body = (
      <div className="cxm-media-only">
        {forwardedFrom && <span className="cxm-overlay-pill" data-pos="top"><Forward size={12} /> От {forwardedFrom}</span>}
        {showName && <span className="cxm-overlay-pill" data-pos={forwardedFrom ? 'second' : 'top'}>{senderName}</span>}
        <Media images={p.images} videos={p.videos} maxWidth={mediaW} maxHeight={p.images.length > 1 ? albumH : singleH} onOpen={ctx.onOpenImage} />
        <time className="cxm-overlay-time" dateTime={m.createdAt}>{time}</time>
      </div>
    );
  } else if (p.emojiCount > 0) {
    const size = (p.emojiCount === 1 ? 56 : p.emojiCount === 2 ? 46 : p.emojiCount === 3 ? 38 : 32) * (ctx.mobile ? 1.08 : 1);
    body = (
      <>
        {showName && <span className="cxm-name cxm-name-outside" style={{ '--tint': tintFor(String(m.authorId)) } as CSSProperties}>{senderName}</span>}
        <div className="cxm-emoji" style={{ fontSize: Math.round(size) }}>
          {renderTextWithEmoji(m.content.trim(), `eo${m.id}`, '1em')}
        </div>
        <div className="cxm-bare-meta">{meta}</div>
      </>
    );
  } else if (p.sticker) {
    body = (
      <>
        {showName && <span className="cxm-name cxm-name-outside" style={{ '--tint': tintFor(String(m.authorId)) } as CSSProperties}>{senderName}</span>}
        <StickerBubble
          sticker={{ url: p.sticker.url, emoji: p.sticker.emoji || '', setName: p.sticker.setName || '' }}
          size={ctx.mobile ? 152 : 132}
          hasReactions={hasReactions}
          isMobileView={ctx.mobile}
          timestamp={time}
        />
      </>
    );
  } else {
    body = (
      <>
        {n && (
          <NoticeCard
            m={m}
            n={n}
            time={time}
            query={ctx.query}
            actorName={!fromSystem && actor ? readerName(actor) : undefined}
            actorId={actor ? String(actor.id) : undefined}
            actorAvatar={actor?.avatar}
          />
        )}
        {forwardedFrom && <div className="cxm-forwarded"><Forward size={14} aria-hidden="true" /> Переслано от {forwardedFrom}</div>}
        {showName && <span className="cxm-name" style={{ '--tint': tintFor(String(m.authorId)) } as CSSProperties}>{senderName}</span>}
        {m.replyToId && (
          <button
            type="button"
            className="cxm-quote"
            onClick={(e) => { e.stopPropagation(); if (m.replyToId) ctx.onJump(String(m.replyToId)); }}
          >
            <b>{reply ? readerName(ctx.users[String(reply.authorId)], reply.authorName) : 'Сообщение'}</b>
            <span>{reply ? previewText(reply) || 'Сообщение' : 'Открыть исходное сообщение'}</span>
          </button>
        )}
        {(p.images.length > 0 || p.videos.length > 0) && (
          <div
            className="cxm-media-top"
            data-single={p.images.length === 1 && !p.videos.length ? 'true' : undefined}
            style={{ '--photo-cap': `${singleH}px` } as CSSProperties}
          >
            <Media images={p.images} videos={p.videos} maxWidth={p.images.length > 1 ? albumW : mediaW} maxHeight={p.images.length > 1 ? albumH : singleH} onOpen={ctx.onOpenImage} />
          </div>
        )}
        {p.audios.map((a, i) => (
          <div key={a.url + i} className="cxm-audio" onClick={(e) => e.stopPropagation()}>
            {a.name && <span>{a.name}</span>}
            <audio src={a.url} controls preload="metadata" />
          </div>
        ))}
        {meeting ? (
          <MeetingInviteCard meeting={meeting} time={time} createdAt={m.createdAt} edited={m.isEdited} />
        ) : p.hasText && !n && (
          <div ref={textRef} className="cxm-text">
            <RichText
              text={m.content}
              query={ctx.query}
              id={m.id}
              mentions={(m.mentions || []).flatMap((uid) => {
                const user = ctx.users[String(uid)];
                return user ? [{ id: String(uid), name: readerName(user), avatar: user.avatar }] : [];
              })}
            />
            {inlineMeta && <span className="cxm-meta-spacer" data-edited={m.isEdited ? 'true' : undefined} aria-hidden="true" />}
          </div>
        )}
        {url && <LinkPreview url={url} isMyMessage={mine} compact />}
        {p.poll && (
          <PollBubble
            poll={p.poll as unknown as PollData}
            messageId={String(m.id)}
            currentUserId={ctx.myId}
            usersById={ctx.usersMap}
            textColor={textColor}
            onVote={ctx.onVote}
          />
        )}
        {p.voice.length > 0 && (
          <div className={p.voiceOnly ? undefined : 'cxm-stack'}>
            {p.voice.map((a, i) => (
              <VoiceMessagePlayer
                key={a.url + i}
                playKey={`${m.id}-voice-${i}`}
                url={a.url}
                duration={a.duration}
                initialPeaks={a.peaks}
                fillBubble={p.voiceOnly}
                textColor={textColor}
                showUnlistenedDot={!mine && !md.voiceListened}
                onListened={() => ctx.onVoiceListened(String(m.id))}
                senderLabel={mine ? 'Вы' : senderName}
                onJumpToSelf={() => ctx.onJump(String(m.id))}
                isMobileView={ctx.mobile}
              />
            ))}
          </div>
        )}
        {p.files.length > 0 && (
          <div className="cxm-stack">
            {p.files.map((a, i) => (
              <FileCard key={a.url + i} att={a} />
            ))}
          </div>
        )}
        {Boolean(md.isSharedItem && md.sharedFileUrl) && <SharedItemCard md={md} onOpenImage={(u) => ctx.onOpenImage(u, [u])} />}
        {inlineMeta ? (
          <span className="cxm-meta-inline">{meta}</span>
        ) : !notification && (!meeting || inBubbleReactions) && (
          <div className="cxm-foot">
            {inBubbleReactions && <Reactions m={m} ctx={ctx} />}
            {!meeting && meta}
          </div>
        )}
      </>
    );
  }

  return (
    <div
      ref={rowRef}
      className="cxm-row"
      data-msg-id={m.id}
      data-search-current={searchCurrent || undefined}
      data-mine={mine ? 'true' : 'false'}
      data-no-avatar={!mine && !avatarCol ? 'true' : undefined}
      data-grouped-prev={groupedPrev ? 'true' : undefined}
      data-grouped-next={groupedNext ? 'true' : undefined}
      data-notice={notification ? 'true' : undefined}
      data-meeting-notice={meeting && notificationsView ? 'true' : undefined}
      data-status={m._status}
      data-media={p.mediaOnly ? 'true' : undefined}
      data-leaving={(m as { _leaving?: boolean })._leaving ? 'true' : undefined}
      data-enter={enter && !motionEligible ? (mine ? 'right' : 'left') : undefined}
      data-motion-enter={enter && motionEligible ? 'true' : undefined}
      data-selected={ctx.selected?.has(String(m.id)) ? 'true' : undefined}
    >
      <MessageLine reactions={m.metadata?.reactions}>
        {ctx.selected && !m._status && (
          <span className="cxm-check" aria-hidden="true">
            {ctx.selected.has(String(m.id)) && <Check size={13} strokeWidth={3} />}
          </span>
        )}
        {avatarCol && (
          <span className="cxm-avatar-col">{!sharedAvatar && <SenderAvatar m={m} ctx={ctx} />}</span>
        )}
        {mine && !inBubbleReactions && <Reactions m={m} ctx={ctx} />}
        <div
          ref={bubbleRef}
          className="cxn-bubble cxm-bubble"
          data-kind={card ? 'notice' : meeting ? 'meeting' : p.mediaOnly ? 'media' : p.voiceOnly ? 'voice' : bubbleless ? 'bare' : notification ? 'notice' : undefined}
          style={{ '--tint': tintFor(String(m.authorId)) } as CSSProperties}
        >
          {body}
          {tail && <Tail />}
        </div>
        {!mine && !inBubbleReactions && <Reactions m={m} ctx={ctx} />}
        {!mine && !ctx.mobile && !notification && !(meeting && notificationsView) && (
          <span className="cxm-hover-cluster">
            <button type="button" className="cxm-reply-btn" tabIndex={-1} onClick={(e) => { e.stopPropagation(); ctx.onReply(m); }} aria-label="Ответить">
              <CornerUpLeft size={13} strokeWidth={2.2} />
            </button>
          </span>
        )}
      </MessageLine>
    </div>
  );
});
