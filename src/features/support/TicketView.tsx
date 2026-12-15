import {
  useEffect, useLayoutEffect, useRef, useState,
  type ClipboardEvent, type DragEvent, type FormEvent,
} from 'react';
import { Archive, ArrowUp, Check, ChevronLeft, Copy, FileText, Flag, Info, MessageCircle, Paperclip, RotateCcw, X } from 'lucide-react';
import { Avatar } from '@/shared/ui/Avatar';
import { attachmentUrl } from '@/shared/ui/format';
import { Select } from '@/shared/ui/Select';
import { Spinner } from '@/shared/ui/Spinner';
import { showToast } from '@/shared/ui/Toast';
import {
  discardSupportUploads, formatTicketDate, getSupportTicket, sendSupportMessage, uploadSupportFile,
  type SupportAttachment, type SupportMessage, type SupportMeta, type SupportPriority, type SupportStatus,
  type SupportTicket, type SupportTicketChange,
} from './api';

function messageRole(ticket: SupportTicket, authorId: string): string {
  const manager = authorId === ticket.managerId;
  const specialist = Boolean(ticket.assigneeId) && authorId === ticket.assigneeId;
  if (manager && specialist) return 'Менеджер и специалист';
  if (specialist) return 'Технический специалист';
  if (manager) return 'Менеджер';
  return 'Участник';
}

async function copyContact(contact: string) {
  try {
    await navigator.clipboard.writeText(contact);
    showToast('Контакт скопирован', 'success');
  } catch {
    showToast('Не удалось скопировать контакт', 'error');
  }
}

interface PendingAttachment {
  key: string;
  name: string;
  previewUrl?: string;
  progress: number;
  attachment?: SupportAttachment;
  error?: string;
}

const IMAGE_NAME_RE = /\.(png|jpe?g|gif|webp|bmp|svg|heic|heif)$/i;
const MAX_ATTACHMENTS = 10;

function MessageAttachments({ attachments }: { attachments: SupportAttachment[] }) {
  if (!attachments.length) return null;
  return (
    <div className="nsp-msg-files">
      {attachments.map((att) => {
        const url = attachmentUrl(att.url);
        if (att.type === 'image') {
          return (
            <a key={att.url} className="nsp-msg-image" href={url} target="_blank" rel="noopener noreferrer" title={att.name}>
              <img src={url} alt={att.name || 'Скриншот'} loading="lazy" />
            </a>
          );
        }
        return (
          <a key={att.url} className="nsp-msg-file" href={url} target="_blank" rel="noopener noreferrer"
            download={att.name || undefined} title={att.name}>
            <FileText size={16} aria-hidden="true" />
            <span>{att.name || 'Файл'}</span>
          </a>
        );
      })}
    </div>
  );
}

interface TicketViewProps {
  ticket: SupportTicket;
  meta: SupportMeta;
  busy: boolean;
  revision: number;
  onBack: () => void;
  onChange: (change: SupportTicketChange) => void;
  onSent: () => void;
}

export default function TicketView({ ticket, meta, busy, revision, onBack, onChange, onSent }: TicketViewProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);

  return (
    <div className="nsp-ticket" data-details={detailsOpen || undefined}>
      <header className="nsp-ticket-head">
        <button type="button" className="nx-icon-btn nsp-back" aria-label="К списку" onClick={onBack}>
          <ChevronLeft size={20} aria-hidden="true" />
        </button>
        <div className="nsp-subject">
          <div className="nsp-meta">
            <span>Обращение #{ticket.id}</span>
            <span className="nsp-meta-status">{ticket.statusLabel} · {ticket.priorityLabel}</span>
            <time dateTime={ticket.createdAt}>{formatTicketDate(ticket.createdAt)} МСК</time>
          </div>
          <h2>{ticket.problem}</h2>
        </div>
        <button type="button" className="nx-ghost nsp-details-btn" aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen(!detailsOpen)}>
          {detailsOpen
            ? <><MessageCircle size={16} aria-hidden="true" /> В чат</>
            : <><Info size={16} aria-hidden="true" /> Детали</>}
        </button>
        <button type="button" className="nx-icon-btn nsp-close" aria-label="К списку" title="К списку" onClick={onBack}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>

      <TicketThread ticket={ticket} meId={meta.me.id} revision={revision} onSent={onSent} />

      <aside className="nsp-properties nx-scroll-y" aria-label="Детали обращения">
        <div className="nsp-customer">
          <Avatar name={ticket.touristName || '?'} seed={ticket.touristName || String(ticket.id)} size={44} />
          <div>
            <h3>Турист</h3>
            <strong>{ticket.touristName || 'Имя не указано'}</strong>
            <p>{ticket.touristContact || 'Контакт не указан'}</p>
          </div>
          {ticket.touristContact && (
            <button type="button" className="nx-icon-btn" title="Скопировать контакт" aria-label="Скопировать контакт"
              onClick={() => void copyContact(ticket.touristContact)}>
              <Copy size={16} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="nsp-fields">
          <div className="nx-label">
            Статус
            <Select
              label="Статус обращения"
              leadingIcon={<span className="nsp-status-dot" data-status={ticket.status} />}
              value={ticket.status}
              disabled={busy}
              onChange={(value) => onChange({ status: value as SupportStatus })}
              groups={[{ options: meta.statuses.map((s) => ({ value: s.id, label: s.label })) }]}
            />
          </div>
          <div className="nx-label">
            Приоритет
            <Select
              label="Приоритет обращения"
              leadingIcon={<Flag size={14} className="nsp-flag" data-priority={ticket.priority} aria-hidden="true" />}
              value={ticket.priority}
              disabled={busy}
              onChange={(value) => onChange({ priority: value as SupportPriority })}
              groups={[{ options: meta.priorities.map((p) => ({ value: p.id, label: p.label })) }]}
            />
          </div>
          <div className="nx-label">
            Категория
            {meta.canManage ? (
              <Select
                label="Категория обращения"
                value={ticket.category}
                disabled={busy}
                searchLabel="Поиск категории"
                onChange={(value) => onChange({ category: value })}
                groups={[{ options: meta.categories.map((c) => ({ value: c.id, label: c.label })) }]}
              />
            ) : (
              <strong>{ticket.categoryLabel}</strong>
            )}
          </div>
          <div className="nx-label">
            Технический специалист
            <strong>{ticket.assigneeName || 'Не назначен'}</strong>
          </div>
        </div>
        <p className="nsp-hint">
          {meta.canManage
            ? 'Технический специалист назначается по категории в настройках «Категории».'
            : 'Категорию и технического специалиста меняет администратор.'}
        </p>

        <div className="nsp-actions">
          {ticket.status === 'in_progress' && (
            <>
              <button type="button" className="nx-primary" disabled={busy} onClick={() => onChange({ status: 'resolved' })}>
                <Check size={14} aria-hidden="true" /> Решено
              </button>
              <button type="button" className="nx-ghost" disabled={busy} onClick={() => onChange({ status: 'closed' })}>
                <Archive size={14} aria-hidden="true" /> Закрыть
              </button>
            </>
          )}
          {ticket.status === 'resolved' && (
            <>
              <button type="button" className="nx-primary" disabled={busy} onClick={() => onChange({ status: 'closed' })}>
                <Archive size={14} aria-hidden="true" /> Закрыть
              </button>
              <button type="button" className="nx-ghost" disabled={busy} onClick={() => onChange({ status: 'in_progress' })}>
                <RotateCcw size={14} aria-hidden="true" /> Вернуть в работу
              </button>
            </>
          )}
          {ticket.status === 'closed' && (
            <button type="button" className="nx-ghost" disabled={busy} onClick={() => onChange({ status: 'in_progress' })}>
              <RotateCcw size={14} aria-hidden="true" /> Вернуть в работу
            </button>
          )}
        </div>

        <dl className="nsp-info">
          <div><dt>Создатель</dt><dd>{ticket.managerName || '—'}</dd></div>
          <div className="nsp-created"><dt>Создано</dt><dd>{formatTicketDate(ticket.createdAt)} МСК</dd></div>
          {ticket.resolvedAt && <div><dt>Решено</dt><dd>{formatTicketDate(ticket.resolvedAt)} МСК</dd></div>}
        </dl>
      </aside>
    </div>
  );
}

// Родитель задаёт key по номеру обращения: черновик, прокрутка и поздние ответы не переходят в соседнюю переписку.
function TicketThread({ ticket, meId, revision, onSent }: Pick<TicketViewProps, 'ticket' | 'revision' | 'onSent'> & { meId: string }) {
  const [messages, setMessages] = useState<SupportMessage[] | null>(null);
  const [error, setError] = useState('');
  const [reply, setReply] = useState('');
  const [pending, setPending] = useState<PendingAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const thread = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const fileInput = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const previewUrls = useRef<Set<string>>(new Set());

  useEffect(() => {
    const urls = previewUrls.current;
    return () => {
      for (const url of urls) { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }
      urls.clear();
    };
  }, []);

  // Поле растёт под текст, но в одну строку — скрепка и отправка стоят с ним вровень.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    const max = Math.min(160, Math.max(34, Math.round(window.innerHeight * 0.24)));
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
  }, [reply]);

  useEffect(() => {
    const controller = new AbortController();
    getSupportTicket(ticket.id, controller.signal)
      .then(({ messages: list }) => {
        if (!controller.signal.aborted) {
          setMessages(list);
          setError('');
        }
      })
      .catch((e: Error) => {
        if (controller.signal.aborted) return;
        setError(e.message);
        setMessages((prev) => prev ?? []);
      });
    return () => controller.abort();
  }, [ticket.id, revision]);

  useLayoutEffect(() => {
    const el = thread.current;
    if (!el) return;
    const follow = () => { if (followLatest.current) el.scrollTop = el.scrollHeight; };
    follow();
    // В том числе при появлении клавиатуры или возврате из «Деталей».
    const resize = new ResizeObserver(follow);
    resize.observe(el);
    return () => resize.disconnect();
  }, [messages]);

  function releasePreview(url?: string) {
    if (!url) return;
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    previewUrls.current.delete(url);
  }

  async function uploadOne(key: string, file: File) {
    try {
      const attachment = await uploadSupportFile(file, (pct) => {
        setPending((prev) => prev.map((item) => (item.key === key ? { ...item, progress: pct } : item)));
      });
      setPending((prev) => {
        if (!prev.some((item) => item.key === key)) {
          void discardSupportUploads([attachment.url]).catch(() => {});
          return prev;
        }
        return prev.map((item) => (item.key === key ? { ...item, attachment, progress: 100 } : item));
      });
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      const message = status === 413 ? 'Файл слишком большой'
        : status ? `Ошибка загрузки (${status})` : 'Не удалось загрузить файл';
      setPending((prev) => prev.map((item) => (item.key === key ? { ...item, error: message } : item)));
    }
  }

  function addFiles(files: File[]) {
    if (!files.length || sending) return;
    const room = MAX_ATTACHMENTS - pending.length;
    if (room <= 0) {
      setError(`Не больше ${MAX_ATTACHMENTS} вложений в одном сообщении`);
      return;
    }
    setError('');
    const chosen = files.slice(0, room);
    if (files.length > room) setError(`Не больше ${MAX_ATTACHMENTS} вложений в одном сообщении`);
    const created: { item: PendingAttachment; file: File }[] = chosen.map((file) => {
      const isImage = file.type.startsWith('image/') || IMAGE_NAME_RE.test(file.name);
      const previewUrl = isImage ? URL.createObjectURL(file) : undefined;
      if (previewUrl) previewUrls.current.add(previewUrl);
      return {
        file,
        item: {
          key: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          name: file.name || 'файл',
          previewUrl,
          progress: 0,
        },
      };
    });
    setPending((prev) => [...prev, ...created.map(({ item }) => item)]);
    for (const { item, file } of created) void uploadOne(item.key, file);
  }

  function removePending(key: string) {
    const item = pending.find((entry) => entry.key === key);
    if (!item) return;
    releasePreview(item.previewUrl);
    if (item.attachment) void discardSupportUploads([item.attachment.url]).catch(() => {});
    setPending((prev) => prev.filter((entry) => entry.key !== key));
  }

  function onPickFiles(event: FormEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const files = Array.from(input.files || []);
    input.value = '';
    addFiles(files);
  }

  function onPasteFiles(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files: File[] = [];
    for (const item of Array.from(event.clipboardData.items || [])) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (!files.length && event.clipboardData.files?.length) files.push(...Array.from(event.clipboardData.files));
    if (files.length) {
      event.preventDefault();
      addFiles(files);
    }
  }

  function onDropFiles(event: DragEvent<HTMLDivElement>) {
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    addFiles(Array.from(event.dataTransfer.files));
  }

  async function sendReply(event: FormEvent) {
    event.preventDefault();
    const text = reply.trim();
    const uploaded = pending.map((item) => item.attachment).filter((item): item is SupportAttachment => Boolean(item));
    const uploading = pending.some((item) => !item.attachment && !item.error);
    const failed = pending.some((item) => Boolean(item.error));
    if (sending || uploading || failed || (!text && !uploaded.length)) return;
    setSending(true);
    setError('');
    try {
      const { message } = await sendSupportMessage(ticket.id, text, uploaded);
      followLatest.current = true;
      setMessages((prev) => prev?.some((m) => m.id === message.id) ? prev : [...(prev ?? []), message]);
      for (const item of pending) releasePreview(item.previewUrl);
      setPending([]);
      setReply('');
      onSent();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  const isAssignee = ticket.assigneeId === meId;
  const isManager = ticket.managerId === meId;
  const replyPlaceholder = isAssignee && !isManager ? 'Ответ менеджеру'
    : isManager && !isAssignee && ticket.assigneeId ? 'Сообщение специалисту' : 'Сообщение по обращению';
  const uploadedCount = pending.filter((item) => Boolean(item.attachment)).length;
  const uploading = pending.some((item) => !item.attachment && !item.error);
  const hasFailed = pending.some((item) => Boolean(item.error));
  // В старых обращениях первое сообщение хранилось в описании.
  const shown = messages?.length === 0 && ticket.description
    ? [{ id: 0, authorId: ticket.managerId, authorName: ticket.managerName || 'Менеджер', text: ticket.description, attachments: [], createdAt: ticket.createdAt }]
    : messages;

  return (
    <section className="nsp-conversation" aria-label="Переписка по обращению" aria-busy={sending || !messages}>
      <div className="nsp-thread nx-scroll-y" ref={thread} role="log" aria-label="Сообщения"
        onScroll={(e) => {
          const el = e.currentTarget;
          followLatest.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}>
        {!shown ? (
          <div className="nx-state"><Spinner size={18} label="Загружаю переписку" /></div>
        ) : !shown.length ? (
          <div className="nx-state"><p>Сообщений пока нет</p></div>
        ) : shown.map((msg) => {
          const role = messageRole(ticket, msg.authorId);
          return (
            <article key={msg.id} className="nsp-msg" data-mine={msg.authorId === meId || undefined}>
              <Avatar name={msg.authorName || '?'} seed={msg.authorId} size={34} />
              <div className="nsp-bubble">
                <header className="nsp-msg-head">
                  <strong>{msg.authorName || 'Участник'}</strong>
                  <span>{role}</span>
                </header>
                {msg.text && <p>{msg.text}</p>}
                <MessageAttachments attachments={msg.attachments || []} />
                <time dateTime={msg.createdAt}>{formatTicketDate(msg.createdAt)}</time>
              </div>
            </article>
          );
        })}
      </div>
      <form className="nsp-reply" onSubmit={sendReply}>
        {error && <p className="nx-error" role="alert">{error}</p>}
        {pending.length > 0 && (
          <div className="nsp-pending" aria-label="Вложения к сообщению">
            {pending.map((item) => (
              <div key={item.key} className="nsp-pending-item" data-error={item.error ? 'true' : undefined}>
                {item.previewUrl
                  ? <img className="nsp-pending-thumb" src={item.previewUrl} alt="" />
                  : <span className="nsp-pending-icon" aria-hidden="true"><FileText size={17} /></span>}
                <span className="nsp-pending-text">
                  <span className="nsp-pending-name" title={item.name}>{item.name}</span>
                  <span className="nsp-pending-state">
                    {item.error || (item.attachment ? 'Готово' : `Загрузка… ${item.progress}%`)}
                  </span>
                </span>
                <button type="button" className="nx-icon-btn nsp-pending-remove" aria-label={`Убрать ${item.name}`}
                  title="Убрать" disabled={sending} onClick={() => removePending(item.key)}>
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="nsp-composer" onDragOver={(e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); }}
          onDrop={onDropFiles}>
          <input ref={fileInput} type="file" multiple hidden onChange={onPickFiles} />
          <button type="button" className="nx-icon-btn nsp-attach-btn" aria-label="Прикрепить файл или скриншот"
            title="Прикрепить файл или скриншот" disabled={sending || pending.length >= MAX_ATTACHMENTS}
            onClick={() => fileInput.current?.click()}>
            <Paperclip size={18} aria-hidden="true" />
          </button>
          <textarea
            ref={input}
            rows={1}
            value={reply}
            maxLength={4000}
            placeholder={replyPlaceholder}
            aria-label="Сообщение по обращению"
            disabled={sending}
            onChange={(e) => setReply(e.target.value)}
            onPaste={onPasteFiles}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <button type="submit" className="nx-primary-round"
            disabled={sending || uploading || hasFailed || (!reply.trim() && !uploadedCount)}
            aria-label={sending ? 'Отправляем…' : 'Отправить'} title="Отправить (Ctrl + Enter)">
            {sending ? <Spinner size={16} /> : <ArrowUp size={20} aria-hidden="true" />}
          </button>
        </div>
      </form>
    </section>
  );
}
