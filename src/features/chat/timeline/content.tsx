import { ScrollTable } from '@/shared/ui/ScrollTable';
import { VideoPlayer } from '@/shared/ui/VideoPlayer';
import { openEventById } from '@/features/calendar';
import { Fragment, memo, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import {
  ArrowRight, Check, Eye, File as FileIcon, FileText, Folder, FolderOpen, Image as ImageIcon, Link2, MessageSquare, Mic,
  PhoneCall, PhoneMissed, PhoneOff, Video,
} from 'lucide-react';
import { viewKindOf } from '@/features/workspace';
import { SectionGlyph } from '@/shared/ui/SectionGlyphs';
import { BellIcon } from '@/shared/ui/BellIcon';
import { FileGlyph, kindOf, useAttachmentMenu } from '@/features/files';
import type { Message, User } from '@/shared/types/chat';
import { renderTextWithEmoji } from '@/shared/emoji/emojiText';
import { Avatar } from '@/shared/ui/Avatar';
import { attachmentUrl, formatTime } from '@/shared/ui/format';
import { knownRatio, rememberRatio, thumbUrl } from '@/shared/ui/media';
import { computeAlbumLayout } from './album';
import { openDocument, releasePreview } from '../store';
import { navigate } from '@/shared/navigation/navigate';
import { internalPath, links } from '@/shared/navigation/routes';
import { showToast } from '@/shared/ui/Toast';
import { openMeetingFromApp } from '@/features/calls/meetingStore';

/**
 * Содержимое сообщения: разбор вложений и отрисовка каждого вида. Правила
 * разбора и размеры — из ChatTimelineV3, чтобы сообщения выглядели и вели себя
 * как раньше.
 */

export type Att = {
  url: string; name?: string; type?: string; mimeType?: string; size?: number;
  width?: number; height?: number; duration?: number; peaks?: number[];
  _previewUrl?: string;
  /** Процент загрузки файла на сервер (пока не дошёл). */
  _uploadProgress?: number;
  /** Почему файл не загрузился — показываем вместо размера. */
  _uploadError?: string;
};

const AUDIO_RE = /\.(mp3|wav|ogg|m4a|aac|flac|opus)(\?|$)/i;
const IMAGE_RE = /\.(png|jpe?g|gif|webp|avif|heic)(\?|$)/i;
const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\uFE0F|\u200D|\s)+$/u;

export function emojiOnlyCount(text: string): number {
  const t = text.trim();
  if (!t || !EMOJI_ONLY.test(t) || /^[\d#*\s]+$/.test(t)) return 0;
  const seg = typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? Array.from(new (Intl as unknown as { Segmenter: new (l: string, o: object) => { segment: (s: string) => Iterable<unknown> } }).Segmenter('ru', { granularity: 'grapheme' }).segment(t.replace(/\s+/g, '')))
    : Array.from(t.replace(/\s+/g, ''));
  return seg.length <= 6 ? seg.length : 0;
}

export interface Parts {
  images: Att[];
  videos: Att[];
  audios: Att[];
  voice: Att[];
  files: Att[];
  hasText: boolean;
  poll?: Record<string, unknown>;
  sticker?: { url: string; emoji?: string; setName?: string };
  emojiCount: number;
  /** Только фото/видео — без подложки пузыря, время поверх картинки. */
  mediaOnly: boolean;
  /** Только голосовое — пузырь целиком занят плеером. */
  voiceOnly: boolean;
}

export function classify(m: Message): Parts {
  const atts = ((m.attachments || []) as Att[]).map((a) => ({ ...a, url: attachmentUrl(a?.url) }));
  const isAudio = (a: Att) => a.type === 'audio' || AUDIO_RE.test(String(a.url || a.name || ''));
  const isImage = (a: Att) => a.type === 'image' || (!a.type && IMAGE_RE.test(String(a.name || a.url)));
  const images = atts.filter(isImage);
  const isVideo = (a: Att) => a.type === 'video' || (!a.type && (a.mimeType?.startsWith('video/') || /\.(mp4|mov|webm|m4v|mkv)(?:[?#]|$)/i.test(a.name || a.url)));
  const videos = atts.filter(isVideo);
  const voice = atts.filter((a) => a.type === 'voice');
  const audios = atts.filter((a) => a.type !== 'voice' && isAudio(a));
  const files = atts.filter((a) => !isImage(a) && !isVideo(a) && a.type !== 'voice' && !isAudio(a));
  const hasText = Boolean(m.content?.trim());
  const poll = m.metadata?.poll;
  const sticker = m.metadata?.sticker?.url ? m.metadata.sticker : undefined;
  const hasMedia = images.length > 0 || videos.length > 0;
  const emojiCount = hasMedia || files.length || voice.length || m.replyToId || poll || sticker ? 0 : emojiOnlyCount(m.content || '');
  return {
    images, videos, audios, voice, files, hasText, poll, sticker, emojiCount,
    mediaOnly: hasMedia && !hasText && !files.length && !audios.length && !m.replyToId,
    voiceOnly: voice.length > 0 && !hasText && !hasMedia && !files.length,
  };
}

// ── Текст: ссылки, эмодзи Apple, подсветка поиска ──────────────────────────

const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"']+|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:ru|com|org|net|io|ai|dev|app|co|me|info|biz|pro|su|by|kz|ua|de|fr|it|es|nl|pl|tr|uk|us|ca|au|br|in|jp|cn|рф)(?:\/[^\s<>"']*)?/giu;
/** Перед ссылкой не должно быть части слова, почты или пути: `mail@vs-travel.ru`, `сайтvs-travel.ru`. */
const URL_BAD_BEFORE = /[\p{L}\p{N}_@/\\-]/u;

function trimUrl(url: string): string {
  return url.replace(/[.,:;!?)\]»]+$/, '');
}

/** Ссылки в тексте — с протоколом и без. `vs-travel.ru` в чате должна стать ссылкой. */
function scanLinks(text: string): Array<{ index: number; url: string }> {
  const out: Array<{ index: number; url: string }> = [];
  URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = URL_RE.exec(text))) {
    const index = m.index;
    const before = index > 0 ? text[index - 1] : '';
    const url = trimUrl(m[0]);
    if (!url || (before && URL_BAD_BEFORE.test(before))) continue;
    if (/^https?:\/\/$/i.test(url)) continue;
    out.push({ index, url });
  }
  return out;
}

function hrefOf(url: string): string {
  return /^(?:https?:\/\/|mailto:)/i.test(url) ? url : `https://${url}`;
}

/** Текст с эмодзи, подсветкой поиска и ссылками — в том числе без `https://`. */
function linkify(text: string, query: string, key: string, mentions?: MentionInfo[]): ReactNode {
  const links = scanLinks(text);
  if (!links.length) return highlight(text, query, key, mentions);
  const out: ReactNode[] = [];
  let at = 0;
  links.forEach((link, i) => {
    if (link.index > at) out.push(<Fragment key={`${key}-t${i}`}>{highlight(text.slice(at, link.index), query, `${key}-t${i}`, mentions)}</Fragment>);
    out.push(
      <a key={`${key}-a${i}`} href={hrefOf(link.url)} target="_blank" rel="noopener noreferrer" onClick={(e) => openLink(e, hrefOf(link.url))}>
        {link.url}
      </a>,
    );
    at = link.index + link.url.length;
  });
  if (at < text.length) out.push(<Fragment key={`${key}-t${links.length}`}>{highlight(text.slice(at), query, `${key}-t${links.length}`, mentions)}</Fragment>);
  return out;
}

const MENTION_BEFORE = '(?<![\\p{L}\\p{N}_])';
const MENTION_AFTER = '(?![\\p{L}\\p{N}_])';

export type MentionInfo = { id?: string; name: string; avatar?: string };

/** Текст с эмодзи Apple и @упоминаниями в рамке с аватаркой и именем.
 *  Подсвечиваем только выбранных при отправке людей из Шара (их id лежат в mentions сообщения):
 *  произвольные @токены вроде имени Telegram-канала не трогаем — они не упоминания. */
function renderEmojiWithMentions(text: string, key: string, mentions?: MentionInfo[]): ReactNode {
  const byName = new Map<string, MentionInfo>();
  for (const info of mentions || []) {
    const name = info.name.trim();
    if (name && !byName.has(name)) byName.set(name, { ...info, name });
  }
  const names = Array.from(byName.keys()).sort((a, b) => b.length - a.length);
  if (!names.length) return renderTextWithEmoji(text, key, '1.15em');
  const out: ReactNode[] = [];
  const alternatives = names.map((name) => `@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${MENTION_AFTER}`);
  const re = new RegExp(`${MENTION_BEFORE}(?:${alternatives.join('|')})`, 'gu');
  let last = 0;
  let part = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      out.push(<Fragment key={`${key}-t${part}`}>{renderTextWithEmoji(text.slice(last, m.index), `${key}-t${part}`, '1.15em')}</Fragment>);
      part += 1;
    }
    const raw = m[0];
    const info = byName.get(raw.slice(1));
    out.push(
      <span key={`${key}-u${part}`} className="cxm-mention">
        {info && (
          <span className="cxm-mention-avatar">
            <Avatar name={info.name} seed={info.id || info.name} src={info.avatar} person size={18} />
          </span>
        )}
        <span className="cxm-mention-name">{raw}</span>
      </span>,
    );
    last = m.index + raw.length;
    part += 1;
  }
  if (last < text.length) {
    out.push(<Fragment key={`${key}-t${part}`}>{renderTextWithEmoji(text.slice(last), `${key}-t${part}`, '1.15em')}</Fragment>);
  }
  return out;
}

function highlight(text: string, query: string, key: string, mentions?: MentionInfo[]): ReactNode {
  const q = query.trim();
  if (!q) return renderEmojiWithMentions(text, key, mentions);
  const re = new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
  return text.split(re).map((part, i) => (i % 2 === 1
    ? <mark key={`${key}-h${i}`} className="cxm-mark">{part}</mark>
    : <Fragment key={`${key}-t${i}`}>{renderEmojiWithMentions(part, `${key}-t${i}`, mentions)}</Fragment>));
}

// ── Markdown ───────────────────────────────────────────────────────────────
// Разметка в сообщениях: **жирный**, *курсив*, ~~зачёркнутый~~, `код`, блоки
// кода, цитаты, списки и задачи, таблицы, заголовки, ссылки. Одиночный Enter
// остаётся переносом строки (remark-breaks), как в любом мессенджере.
// Безопасно: HTML не отображается, javascript:-ссылки вырезаются, картинки по
// чужим ссылкам не грузятся (показываем ссылкой — иначе ими можно следить за
// прочтением). Внутри разметки работают эмодзи Apple и подсветка поиска.

/** Есть ли в тексте разметка — иначе обходимся быстрым путём без парсера. */
const MD_HINT = /(\*\*|__|~~|`|^\s{0,3}#{1,6}\s|^\s{0,3}>|^\s{0,3}[-*+]\s|^\s{0,3}\d+[.)]\s|\[[^\]]+\]\([^)]+\)|^\s*\|.*\|\s*$|(^|\s)[*_][^\s*_][^*_\n]*[*_](?=\s|$|[.,!?]))/m;

function mapText(children: ReactNode, query: string, key: string, mentions?: MentionInfo[]): ReactNode {
  if (typeof children === 'string') return linkify(children, query, key, mentions);
  if (Array.isArray(children)) return children.map((c, i) => (typeof c === 'string' ? <Fragment key={i}>{linkify(c, query, `${key}-${i}`, mentions)}</Fragment> : c));
  return children;
}

/** Ссылка на страницу самого Шара (документ, чат…) открывается внутри приложения, остальные — как обычно. */
function openLink(e: React.MouseEvent, href?: string) {
  e.stopPropagation();
  const inside = href ? internalPath(href) : null;
  if (inside && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.button === 0) {
    e.preventDefault();
    navigate(inside);
  }
}

function mdComponents(query: string, id: string, mentions?: MentionInfo[]): Components {
  const t = (tag: string) => function Wrapped({ children }: { children?: ReactNode }) {
    const Tag = tag as 'p';
    return <Tag>{mapText(children, query, `${id}-${tag}`, mentions)}</Tag>;
  };
  return {
    p: t('p'), li: t('li'), strong: t('strong'), em: t('em'), del: t('del'), td: t('td'), th: t('th'),
    h1: t('h4'), h2: t('h4'), h3: t('h5'), h4: t('h5'), h5: t('h6'), h6: t('h6'),
    a: ({ href, children }) => (
      <a href={href} target="_blank" rel="noopener noreferrer" onClick={(e) => openLink(e, href)}>{children}</a>
    ),
    img: ({ src, alt }) => (
      <a href={typeof src === 'string' ? src : undefined} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>{alt || 'Картинка'}</a>
    ),
    table: ({ children }) => <ScrollTable className="cxm-md-table"><table>{children}</table></ScrollTable>,
    pre: ({ children }) => <pre className="cxm-md-pre">{children}</pre>,
    input: ({ checked }) => <input type="checkbox" checked={Boolean(checked)} disabled readOnly />,
  };
}

const MD_PLUGINS = [remarkGfm, remarkBreaks];

export const RichText = memo(function RichText({ text, query = '', id, mentions }: { text: string; query?: string; id: string; mentions?: MentionInfo[] }) {
  if (MD_HINT.test(text)) {
    return (
      <div className="cxm-md">
        <ReactMarkdown remarkPlugins={MD_PLUGINS} skipHtml components={mdComponents(query, id, mentions)}>{text}</ReactMarkdown>
      </div>
    );
  }
  return <>{linkify(text, query, id, mentions)}</>;
});

export function firstUrl(text?: string): string | null {
  const url = scanLinks(text || '')[0]?.url;
  return url ? hrefOf(url) : null;
}

// ── Фото: одно или альбом, по настоящим пропорциям ──────────────────────────

type PhotoState = 'loading' | 'ok' | 'error';
const visiblePhotos = new Map<Element, () => void>();
let photoObserver: IntersectionObserver | undefined;

function whenPhotoVisible(img: HTMLImageElement, show: () => void) {
  photoObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const callback = visiblePhotos.get(entry.target);
      visiblePhotos.delete(entry.target);
      photoObserver?.unobserve(entry.target);
      callback?.();
    }
  });
  visiblePhotos.set(img, show);
  photoObserver.observe(img);
  return () => { photoObserver?.unobserve(img); visiblePhotos.delete(img); };
}

/** Фото в ленте: превью под реальную ширину, не оригинал. Превью недоступно —
 *  оригинал; не открылся и он — заглушка с повтором, а не битая картинка.
 *
 *  Переход на оригинал запоминается отдельно от загрузки: раньше после
 *  удачной загрузки оригинала лента снова брала превью, то снова падало — и
 *  фото, которое только что показалось, превращалось в «Не загрузилось». */
function Photo({ att, style, width, onOpen, className }: {
  att: Att; style?: React.CSSProperties; width: number; onOpen: () => void; className?: string;
}) {
  const server = thumbUrl(att.url, width);
  const preview = att._previewUrl && att._previewUrl !== server ? att._previewUrl : undefined;
  const [serverReady, setServerReady] = useState(false);
  const [state, setState] = useState<PhotoState>('loading');
  const [original, setOriginal] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const image = useRef<HTMLImageElement>(null);

  // Только что отправленное фото: пока серверная копия не скачана и не
  // декодирована, показываем локальное превью — подмена происходит, когда
  // новая картинка уже готова, без пустого кадра. После подмены превью (blob)
  // освобождается: иначе вкладка держала бы в памяти полные файлы.
  useEffect(() => {
    if (!preview || att.url.startsWith('blob:')) return undefined;
    let alive = true;
    const im = new Image();
    im.src = server;
    im.decode()
      .then(() => { if (alive) { setServerReady(true); releasePreview(preview); } })
      .catch(() => { /* сервер не отдал — остаёмся на превью, onError ниже решит дальше */ });
    return () => { alive = false; };
  }, [preview, server, att.url]);

  const thumb = preview && !serverReady ? preview : server;
  const src = original ? att.url : thumb;
  const canTryOriginal = !original && thumb !== att.url && (!preview || serverReady);
  useEffect(() => {
    const img = image.current;
    if (!img || state !== 'loading') return undefined;
    let timer = 0;
    const stop = whenPhotoVisible(img, () => {
      if (img.complete) return;
      timer = window.setTimeout(() => {
        if (img.complete) return;
        if (canTryOriginal) setOriginal(true);
        else setState('error');
      }, canTryOriginal ? 4500 : 12000);
    });
    return () => { stop(); window.clearTimeout(timer); };
  }, [src, state, attempt, canTryOriginal]);
  if (state === 'error') {
    return (
      <button
        type="button"
        className={`cxm-photo cxm-photo-error ${className || ''}`}
        style={style}
        onClick={(e) => { e.stopPropagation(); setState('loading'); setOriginal(false); setAttempt((n) => n + 1); }}
      >
        <ImageIcon size={22} aria-hidden="true" />
        <span>Не загрузилось · повторить</span>
      </button>
    );
  }
  return (
    <img
      // Ключ — только номер попытки: при смене адреса (превью → сервер,
      // превью ленты → оригинал) элемент не пересоздаётся и не мигает пустым.
      key={attempt}
      ref={image}
      src={attempt && !/^(?:blob:|data:)/.test(src) ? `${src}${src.includes('?') ? '&' : '?'}r=${attempt}` : src}
      alt={att.name || 'Фото'}
      className={`cxm-photo ${className || ''}`}
      data-loaded={state === 'ok' ? 'true' : undefined}
      loading="lazy"
      decoding="async"
      draggable={false}
      style={style}
      onLoad={(e) => {
        const img = e.currentTarget;
        if (img.naturalWidth && img.naturalHeight) {
          // Пропорции пригодятся при следующем открытии. Текущая рамка остаётся на месте.
          rememberRatio(att.url, img.naturalWidth / img.naturalHeight);
        }
        // Размытая подложка переиспользует уже загруженную картинку.
        img.closest<HTMLElement>('.cxm-media-top[data-single]')?.style.setProperty(
          '--media-bg', `url("${img.currentSrc.replace(/"/g, '%22')}")`,
        );
        setState('ok');
      }}
      onError={() => {
        if (preview && !serverReady) return; // превью живо, серверную копию ждём отдельно
        if (canTryOriginal) { setOriginal(true); return; }
        // Сеть моргнула — одна тихая повторная попытка, прежде чем звать человека.
        if (attempt === 0) { setAttempt(1); return; }
        setState('error');
      }}
      onClick={(e) => { e.stopPropagation(); onOpen(); }}
    />
  );
}

const ratioOf = (a: Att, fallback: number) => knownRatio(a.url)
  || (a.width && a.height ? a.width / a.height : fallback);

/** Процент загрузки поверх фото — как в Telegram: видно, что файл ещё уходит. */
function UploadBadge({ att }: { att: Att }) {
  if (att._uploadError) {
    return <span className="cxm-upload-badge" data-error="true" title={att._uploadError}>Не загрузилось</span>;
  }
  if (att._uploadProgress === undefined || att._uploadProgress >= 100) return null;
  const pct = Math.max(0, Math.min(99, Math.round(att._uploadProgress)));
  return (
    <span className="cxm-upload-badge" role="status" aria-label={`Загрузка ${pct}%`}>
      <span className="cxm-upload-badge-value">{pct}%</span>
    </span>
  );
}

export function Media({ images, videos, maxWidth, maxHeight, onOpen }: {
  images: Att[]; videos: Att[]; maxWidth: number; maxHeight: number; onOpen: (url: string, all: string[]) => void;
}) {
  const ratios = useMemo(() => images.map((image) => ratioOf(image, images.length === 1 ? 4 / 3 : 1.4)), [images]);
  const all = images.map((i) => i.url);
  let photos: ReactNode = null;
  if (images.length === 1) {
    const r = ratios[0];
    let w = maxWidth;
    let h = w / r;
    if (h > maxHeight) { h = maxHeight; w = h * r; }
    photos = (
      <>
        <Photo
          att={images[0]}
          className="cxm-photo-single"
          // aspect-ratio держит место до загрузки там, где высота считается сама (фото с подписью).
          style={{ width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)), aspectRatio: String(r) }}
          width={Math.max(1, Math.round(w))}
          onOpen={() => onOpen(images[0].url, all)}
        />
        <UploadBadge att={images[0]} />
      </>
    );
  } else if (images.length > 1) {
    const layout = computeAlbumLayout(ratios, maxWidth, 2, maxHeight);
    photos = (
      <div className="cxm-album" style={{ width: layout.width, height: layout.height }}>
        {images.slice(0, 4).map((img, i) => {
          const b = layout.boxes[i];
          if (!b) return null;
          return (
            <div key={img.url + i} className="cxm-album-cell" style={{ left: b.x, top: b.y, width: b.w, height: b.h }}>
              <Photo att={img} className="cxm-photo-fill" width={Math.round(b.w)} onOpen={() => onOpen(img.url, all)} />
              <UploadBadge att={img} />
              {i === 3 && images.length > 4 && <span className="cxm-album-more">+{images.length - 4}</span>}
            </div>
          );
        })}
      </div>
    );
  }
  return (
    <>
      {photos}
      {videos.map((v, i) => (
        <VideoPlayer key={v.url + i} className="cxm-video" src={v.url} name={v.name} width={v.width} height={v.height} />
      ))}
    </>
  );
}

// ── Уведомление (чат «Уведомления» и системные карточки) ───────────────────

const NOTIFICATION_LABEL: Record<string, string> = {
  new_task: 'Новая задача',
  task_updated: 'Обновление задачи',
  task_status_changed: 'Изменение статуса',
  new_comment: 'Новый комментарий',
  mention: 'Упоминание',
  new_executor: 'Новый исполнитель',
  lead: 'Заявки',
  support: 'Техподдержка',
  removed_executor: 'Исполнитель удалён',
  post_updated: 'Обновление публикации',
  post_status_changed: 'Статус публикации',
  post_new_comment: 'Комментарий к публикации',
  office_access: 'Доступ в Офисе',
  task_folder_access: 'Доступ к папке задач',
  task_route_step: 'Этап триггера',
  task_route_done: 'Триггер завершён',
  task_route_trigger: 'Триггер задачи',
  info: 'Уведомление',
};

const OFFICE_ACTION: Record<string, string> = {
  note: 'Открыть заметку',
  document: 'Открыть документ',
  table: 'Открыть таблицу',
  presentation: 'Открыть презентацию',
};

type AnyMeta = Record<string, unknown>;
const str = (v: unknown) => (v == null ? '' : String(v));

export function notificationInfo(m: Message) {
  const md = (m.metadata || {}) as AnyMeta;
  const taskId = str(m.linkedTaskId || md.linkedTaskId || md.linked_task_id || md.taskId || md.todoId);
  const taskListId = str(md.linkedTaskListId || md.linked_task_list_id);
  const eventId = str(m.linkedEventId || md.linkedEventId || md.linked_event_id || md.eventId);
  const postId = str(m.linkedPostId || md.linkedPostId || md.linked_post_id);
  const chatId = str(m.linkedChatId || md.linkedChatId || md.linked_chat_id);
  const fileId = str(md.linkedFileId || md.fileId);
  const folderId = str(md.linkedFolderId || md.folderId);
  const leadId = str(md.linkedLeadId);
  const supportTicketId = str(md.linkedSupportTicketId);
  const officeId = str(md.linkedOfficeId || md.officeId);
  const officeKind = str(md.linkedOfficeKind || md.officeKind);
  const actionUrl = str(md.actionUrl).trim();
  const type = str(m.notificationType).trim().toLowerCase();
  const manager = str(md.source) === 'manager';
  const label = type === 'event_reminder' ? '' : manager ? 'Колокольчик' : (NOTIFICATION_LABEL[type] || 'Уведомление');

  let action: { label: string; icon: ReactNode; run: () => void } | null = null;
  const go = (url: string) => () => { navigate(url); };
  if (actionUrl) action = { label: str(md.actionLabel).trim() || 'Открыть в менеджерке', icon: <BellIcon size={14} />, run: () => { window.open(actionUrl, '_blank', 'noopener,noreferrer'); } };
  else if (leadId) action = { label: 'Открыть заявку', icon: <ArrowRight size={14} />, run: go(links.lead(leadId)) };
  else if (supportTicketId) action = { label: 'Открыть обращение', icon: <ArrowRight size={14} />, run: go(links.supportTicket(supportTicketId)) };
  else if (taskId) action = { label: 'Открыть задачу', icon: <SectionGlyph id="tasks" size={14} />, run: go(links.task(taskId)) };
  else if (taskListId) action = { label: 'Открыть папку', icon: <SectionGlyph id="tasks" size={14} />, run: go(links.taskFolder(taskListId)) };
  // Событие открывается здесь же, в редакторе календаря, — без ухода со страницы.
  else if (eventId) action = { label: 'Открыть событие', icon: <SectionGlyph id="calendar" size={14} />, run: () => { void openEventById(eventId); } };
  else if (chatId) action = { label: 'Открыть чат', icon: <ArrowRight size={14} />, run: go(links.chat(chatId)) };
  else if (officeId) action = { label: OFFICE_ACTION[officeKind] || 'Открыть в Офисе', icon: <FileText size={14} />, run: go(links.office(officeKind || undefined, officeId)) };
  else if (fileId) action = { label: 'Открыть файл', icon: <FileIcon size={14} />, run: go(links.file(fileId)) };
  else if (folderId) action = { label: 'Открыть папку', icon: <FolderOpen size={14} />, run: go(links.folder(folderId)) };

  const icon = officeId ? <FileText size={14} /> : taskId || taskListId ? <SectionGlyph id="tasks" size={14} /> : eventId ? <SectionGlyph id="calendar" size={14} /> : <BellIcon size={14} />;
  // Вид — для значка и его цвета в карточке (NoticeCard).
  const kind: NoticeKind = manager ? 'manager'
    : type.includes('comment') || type === 'mention' ? 'comment'
      : officeId ? 'office' : taskId || taskListId ? 'task' : eventId ? 'event' : postId ? 'post' : chatId ? 'chat' : fileId || folderId ? 'file' : 'info';
  const typeLabel = label || (type === 'event_reminder' ? 'Напоминание' : KIND_LABEL[kind]);
  return {
    label, icon, action, kind, typeLabel,
    fromUserId: str(md.fromUserId || md.from_user_id), fromUserName: str(md.fromUserName || md.from_user_name).trim(),
  };
}

export type NoticeKind = 'event' | 'task' | 'comment' | 'post' | 'chat' | 'file' | 'office' | 'manager' | 'info';
const KIND_LABEL: Record<NoticeKind, string> = {
  event: 'Событие', task: 'Задача', comment: 'Комментарий', post: 'Публикация', chat: 'Чат', file: 'Файл',
  office: 'Документ', manager: 'Колокольчик', info: 'Уведомление',
};
const KIND_ICON: Record<NoticeKind, ComponentType<{ size?: number }>> = {
  event: (p) => <SectionGlyph id="calendar" {...p} />,
  task: (p) => <SectionGlyph id="tasks" {...p} />,
  comment: MessageSquare,
  post: FileText,
  chat: MessageSquare,
  file: FolderOpen,
  office: FileText,
  manager: BellIcon,
  info: BellIcon,
};

/** Эмодзи в начале строки — сервер ставит их вместо значка вида; у нас значок свой. */
const LEADING_EMOJI = /^(?:\p{Extended_Pictographic}|\p{Emoji_Presentation}|\uFE0F|\u200D|\s)+/u;
const norm = (t: string) => t.replace(LEADING_EMOJI, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Заголовок — первая строка без эмодзи; тело — остальное, если оно не
 *  повторяет заголовок (сервер часто присылает одно и то же дважды). */
export function splitNotice(content: string): { title: string; body: string } {
  const lines = (content || '').split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const title = (lines[0] || '').replace(LEADING_EMOJI, '').trim();
  const rest = lines.slice(1).filter((l) => norm(l) !== norm(title));
  return { title, body: rest.join('\n') };
}

/** Карточка уведомления — как в Центре уведомлений macOS: значок вида,
 *  тип и время, заголовок, тело, от кого, одно тихое действие-ссылка. */
export function NoticeCard({ m, n, time, query, actorName, actorId, actorAvatar }: {
  m: Message; n: ReturnType<typeof notificationInfo>; time: string; query: string;
  actorName?: string; actorId?: string; actorAvatar?: string;
}) {
  const { title, body } = splitNotice(m.content || '');
  const Icon = KIND_ICON[n.kind];
  return (
    <article className="cxm-notice" data-kind={n.kind}>
      <span className="cxm-notice-icon" aria-hidden="true"><Icon size={24} /></span>
      <div className="cxm-notice-main">
        <div className="cxm-notice-top">
          <span className="cxm-notice-type">{n.typeLabel}</span>
          <time dateTime={m.createdAt}>{time}</time>
        </div>
        {title && <div className="cxm-notice-title">{highlight(title, query, `nt-${m.id}`)}</div>}
        {body && <div className="cxm-notice-body">{highlight(body, query, `nb-${m.id}`)}</div>}
        {actorName && (
          <div className="cxm-notice-from">
            <Avatar name={actorName} seed={actorId || actorName} src={actorAvatar} person size={16} />
            <span>{actorName}</span>
          </div>
        )}
        {n.action && (
          <button type="button" className="cxm-notice-link" onClick={(e) => { e.stopPropagation(); n.action!.run(); }}>
            {n.action.label}<ArrowRight size={14} aria-hidden="true" />
          </button>
        )}
      </div>
    </article>
  );
}

// ── Строка голосовой комнаты: «вошёл / вышел / пропущен» ───────────────────

export function CallLine({ m }: { m: Message }) {
  const md = (m.metadata || {}) as AnyMeta;
  const missed = md.callStatus === 'missed';
  const left = md.callAction === 'left';
  const tone = missed ? 'danger' : left ? 'off' : 'ok';
  return (
    <div className="cxm-call" data-tone={tone}>
      {missed ? <PhoneMissed size={14} /> : left ? <PhoneOff size={14} /> : <Mic size={14} />}
      <span>{m.content}</span>
      <time dateTime={m.createdAt}>{formatTime(m.createdAt)}</time>
    </div>
  );
}

// ── Карточка файла или папки, которой поделились ────────────────────────────

// ── Карточка приглашения на групповой звонок (как в Телемосте) ─────────────

export interface MeetingInviteCardData {
  token: string;
  title: string;
  url: string;
  link: string;
  creatorName: string;
  expiresAt: number;
}

export function meetingInviteOf(md: AnyMeta): MeetingInviteCardData | null {
  const raw = md.meeting;
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as AnyMeta;
  const token = str(r.token).trim();
  if (!token) return null;
  return {
    token,
    title: str(r.title).trim() || 'Групповой звонок',
    url: str(r.url).trim() || `/call/${encodeURIComponent(token)}`,
    link: str(r.link).trim(),
    creatorName: str(r.creatorName).trim(),
    expiresAt: Number(r.expiresAt) || 0,
  };
}

export function MeetingInviteCard({ meeting, time, createdAt, edited }: {
  meeting: MeetingInviteCardData;
  time?: string;
  createdAt?: string;
  edited?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const link = meeting.link.startsWith('http')
    ? meeting.link
    : `${typeof window !== 'undefined' ? window.location.origin : ''}/call/${encodeURIComponent(meeting.token)}`;
  const join = () => { void openMeetingFromApp(meeting.token); };
  const copy = async (event: React.MouseEvent) => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      showToast('Ссылка на звонок скопирована', 'success');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      showToast('Не удалось скопировать ссылку', 'error');
    }
  };
  return (
    <div className="cxm-meeting" role="group" aria-label={`Групповой звонок: ${meeting.title}`}>
      <div className="cxm-meeting-top">
        <span className="cxm-meeting-icon" aria-hidden="true"><PhoneCall size={18} /></span>
        <span className="cxm-meeting-text">
          <b>{meeting.title}</b>
          <span>{meeting.creatorName ? `${meeting.creatorName} приглашает` : 'Групповой звонок'}</span>
        </span>
        {time && (
          <span className="cxm-meeting-meta">
            {edited && <span>изм.</span>}
            <time dateTime={createdAt}>{time}</time>
          </span>
        )}
      </div>
      <div className="cxm-meeting-bottom">
        <div className="cxm-meeting-link" title={link}>{link}</div>
        <div className="cxm-meeting-actions">
          <button type="button" className="cxm-meeting-join" onClick={(e) => { e.stopPropagation(); join(); }}>
            Присоединиться
          </button>
          <button
            type="button"
            className="cxm-meeting-copy"
            onClick={(e) => void copy(e)}
            aria-label="Скопировать ссылку"
            title="Скопировать ссылку"
          >
            {copied ? <Check size={15} /> : <Link2 size={15} />}
          </button>
        </div>
      </div>
    </div>
  );
}

export function SharedItemCard({ md, onOpenImage }: { md: AnyMeta; onOpenImage: (url: string) => void }) {
  const url = str(md.sharedFileUrl);
  const itemId = str(md.itemId);
  const type = str(md.sharedFileType);
  const preview = str(md.sharedFilePreview);
  const icon = type === 'folder' ? <Folder size={20} /> : type === 'image' ? <ImageIcon size={20} /> : type === 'video' ? <Video size={20} /> : <FileText size={20} />;
  return (
    <button
      type="button"
      className="cxm-shared"
      onClick={(e) => {
        e.stopPropagation();
        // Превью нужно только карточке. Просмотр и буфер обмена должны получать оригинал.
        if (type === 'image') onOpenImage(url);
        else if (itemId) navigate(type === 'folder' ? links.folder(itemId) : links.file(itemId));
        else window.open(url, '_blank', 'noopener');
      }}
    >
      {preview ? <img src={preview} alt="" /> : <span className="cxm-shared-icon">{icon}</span>}
      <span className="cxm-shared-text">
        <b>{str(md.sharedFileName)}</b>
        <span>Открыть в файлах</span>
      </span>
    </button>
  );
}

export function readerName(u: User | undefined, fallback = ''): string {
  if (!u) return fallback;
  return (u.name || u.username || fallback).trim();
}

// ── Файл: расширение, имя, размер, скачивание ───────────────────────────────

function fmtSize(b?: number): string {
  if (!b || b <= 0) return '';
  if (b < 1024) return `${b} Б`;
  if (b < 1048576) return `${(b / 1024).toFixed(1).replace('.', ',')} КБ`;
  return `${(b / 1048576).toFixed(1).replace('.', ',')} МБ`;
}

/** Круговой индикатор загрузки вокруг значка файла — как в Telegram. */
function UploadRing({ pct }: { pct: number }) {
  const value = Math.max(0, Math.min(99, Math.round(pct)));
  const r = 15;
  const c = 2 * Math.PI * r;
  return (
    <svg className="cxm-upload-ring" viewBox="0 0 36 36" width="36" height="36" role="img" aria-label={`Загрузка ${value}%`}>
      <circle className="cxm-upload-ring-track" cx="18" cy="18" r={r} />
      <circle
        className="cxm-upload-ring-value"
        cx="18" cy="18" r={r}
        strokeDasharray={c}
        strokeDashoffset={c * (1 - value / 100)}
        transform="rotate(-90 18 18)"
      />
    </svg>
  );
}

/**
 * Файл в переписке: значок формата (тот же набор, что в «Файлах»), имя, размер. Нажатие на карточку — выбор: просмотр,
 * открыть копию в редакторе Шара, сохранить в «Файлы» или на устройство (то же меню, что у вложений в почте).
 * Справа — быстрая кнопка просмотра в боковой панели у файлов, которые она умеет показать.
 *
 * Пока файл уходит на сервер, вместо размера — его собственный процент и кольцо
 * вокруг значка. Не загрузился — вместо размера причина, а не общее «Не доставлено».
 */
export function FileCard({ att }: { att: Att }) {
  const name = att.name || decodeURIComponent(att.url.split('/').pop() || 'Файл');
  const viewable = viewKindOf(name) !== null;
  const uploading = att._uploadProgress !== undefined && att._uploadProgress < 100 && !att._uploadError;
  const pct = Math.max(0, Math.min(99, Math.round(att._uploadProgress ?? 0)));
  const view = () => openDocument({ url: att.url, name, size: att.size });
  const menu = useAttachmentMenu({ url: att.url, name, size: att.size }, { onView: view });
  const card = (
    <button
      type="button"
      className="cxm-file"
      data-uploading={uploading ? 'true' : undefined}
      data-failed={att._uploadError ? 'true' : undefined}
      aria-haspopup="menu"
      title={att._uploadError || 'Действия с файлом'}
      onClick={(e) => { if (uploading) return; menu.open({ element: e.currentTarget, align: 'start' }); }}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); if (!uploading) menu.open({ x: e.clientX, y: e.clientY }); }}
    >
      <span className="cxm-file-ext">
        <FileGlyph name={name} kind={kindOf(name)} size="sm" />
        {uploading && <UploadRing pct={pct} />}
      </span>
      <span className="cxm-file-text">
        <b>{name}</b>
        <span className="cxm-file-sub" data-failed={att._uploadError ? 'true' : undefined} data-uploading={uploading ? 'true' : undefined}>
          {att._uploadError ? att._uploadError : uploading ? `Загрузка ${pct}%` : fmtSize(att.size)}
        </span>
      </span>
    </button>
  );
  if (!viewable || uploading || att._uploadError) return <>{card}{menu.node}</>;
  return (
    <div className="cxm-file-wrap" style={{ '--file-actions': 1 } as React.CSSProperties}>
      {card}
      <div className="cxm-file-actions">
        <button type="button" title="Просмотр" aria-label={`Просмотр: ${name}`} onClick={(e) => { e.stopPropagation(); view(); }}>
          <Eye size={17} aria-hidden="true" />
        </button>
      </div>
      {menu.node}
    </div>
  );
}

