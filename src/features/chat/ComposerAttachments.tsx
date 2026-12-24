import { useEffect, useRef, useState } from 'react';
import { BarChart3, Camera, ChevronLeft, ChevronRight, Images, Play, X } from 'lucide-react';
import { FileGlyph, fmtBytes, kindOf } from '@/features/files';
import { Menu, MenuItem, Sheet, type MenuAnchor } from '@/shared/ui/overlay';
import { SectionGlyph } from '@/shared/ui/SectionGlyphs';
import { VideoPlayer } from '@/shared/ui/VideoPlayer';
import { lazyComponent } from '@/shared/ui/lazy';
import { ComposerAttach } from './composerIcons';
import { ReminderIcon } from './messageIcons';
import './composerAttachments.css';

const CloudAttachments = lazyComponent(() => import('./CloudAttachments'));
const ids = new WeakMap<File, number>();
let nextId = 0;
function attachmentKey(file: File) {
  if (!ids.has(file)) ids.set(file, ++nextId);
  return ids.get(file);
}

export function AttachmentMenu({ anchor, limit, mobile, onClose, onAdd, onPoll, onSchedule }: {
  anchor: MenuAnchor | null; limit: number; mobile: boolean; onClose: () => void; onAdd: (files: FileList | File[]) => void;
  onPoll?: () => void; onSchedule?: () => void;
}) {
  const [cloud, setCloud] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const choose = (kind: 'media' | 'file' | 'camera') => {
    const el = input.current;
    if (!el) return;
    el.accept = kind === 'file' ? '' : kind === 'camera' ? 'image/*' : 'image/*,video/*';
    el.multiple = kind !== 'camera';
    if (kind === 'camera') el.setAttribute('capture', 'environment');
    else el.removeAttribute('capture');
    el.click();
    onClose();
  };
  return (
    <>
      <input ref={input} type="file" hidden multiple onChange={(e) => {
        if (e.target.files) onAdd(Array.from(e.target.files));
        e.target.value = '';
      }} />
      {anchor && (
        <Menu anchor={anchor} label="Прикрепить" onClose={onClose} panelClass="cxa-menu">
          <div className="cxa-sources" role="menu" aria-label="Источники вложений">
            <button type="button" className="nx-menu-item" role="menuitem" disabled={!limit} onClick={() => choose('media')}>
              <Images size={23} strokeWidth={1.6} /><span>Фото и видео</span>
            </button>
            <button type="button" className="nx-menu-item" role="menuitem" disabled={!limit} onClick={() => choose('file')}>
              <ComposerAttach size={24} /><span>Файл</span>
            </button>
            <button type="button" className="nx-menu-item" role="menuitem" disabled={!limit} onClick={() => { onClose(); setCloud(true); }}>
              <SectionGlyph id="files" size={25} /><span>Из Шара</span>
            </button>
          </div>
          {!limit && <p className="cxa-limit">В сообщении уже 10 файлов</p>}
          {(mobile || onPoll || onSchedule) && <div className="cxa-extra" role="menu" aria-label="Другие действия">
            {mobile && <MenuItem icon={<Camera size={19} strokeWidth={1.6} />} disabled={!limit} onSelect={() => choose('camera')}>Камера</MenuItem>}
            {onPoll && <MenuItem icon={<BarChart3 size={19} strokeWidth={1.65} />} onSelect={() => { onClose(); onPoll(); }}>Создать опрос</MenuItem>}
            {onSchedule && <MenuItem icon={<ReminderIcon size={19} />} onSelect={() => { onClose(); onSchedule(); }}>Отправить позже</MenuItem>}
          </div>}
        </Menu>
      )}
      {cloud && <CloudAttachments limit={limit} onAdd={onAdd} onClose={() => setCloud(false)} />}
    </>
  );
}

function Preview({ file, full = false }: { file: File; full?: boolean }) {
  const kind = kindOf(file.name, undefined, file.type);
  const media = kind === 'image' || kind === 'video' || (kind === 'audio' && full);
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!media) return;
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file, media]);
  if (!media || failed) return <FileGlyph kind={kind} name={file.name} size={full ? 'lg' : 'sm'} />;
  if (!url) return null;
  if (kind === 'video' && full) return <VideoPlayer src={url} name={file.name} />;
  if (kind === 'video') return <><video src={url} preload="metadata" playsInline muted onError={() => setFailed(true)} /><Play size={16} fill="currentColor" /></>;
  if (kind === 'audio') return <audio controls src={url} onError={() => setFailed(true)} />;
  return <img src={url} alt="" draggable={false} onError={() => setFailed(true)} />;
}

export function AttachmentStrip({ files, onChange }: { files: File[]; onChange: (files: File[]) => void }) {
  const [selected, setSelected] = useState<File | null>(null);
  const index = selected ? files.indexOf(selected) : -1;
  const list = useRef<HTMLDivElement>(null);
  const lastCount = useRef(0);
  useEffect(() => {
    const el = list.current;
    if (el && lastCount.current < files.length) {
      el.scrollTo({ left: el.scrollWidth, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    }
    lastCount.current = files.length;
  }, [files]);
  const remove = (file: File) => {
    if (file === selected) setSelected(null);
    onChange(files.filter((f) => f !== file));
  };
  const move = (offset: number) => {
    const next = [...files];
    next.splice(index + offset, 0, ...next.splice(index, 1));
    onChange(next);
  };
  return (
    <div className="cxa-strip">
      <div className="cxa-summary">
        <span aria-live="polite">Вложения · {files.length} / 10 · {fmtBytes(files.reduce((n, f) => n + f.size, 0))}</span>
        {files.length > 1 && <button type="button" onClick={() => onChange([])}>Убрать все</button>}
      </div>
      <div ref={list} className="cxa-list" role="list" aria-label="Вложения к отправке">
        {files.map((file) => {
          const media = ['image', 'video'].includes(kindOf(file.name, undefined, file.type));
          return (
            <div className="cxa-card" role="listitem" key={attachmentKey(file)} data-media={media || undefined}>
              <button type="button" className="cxa-open" aria-label={`Просмотреть ${file.name}`} title={file.name} onClick={() => setSelected(file)}>
                <Preview file={file} />
                {!media && <span>{file.name}<small>{fmtBytes(file.size)}</small></span>}
              </button>
              <button type="button" className="cxa-remove" onClick={() => remove(file)} aria-label={`Убрать ${file.name}`}><X size={12} strokeWidth={2.5} /></button>
            </div>
          );
        })}
      </div>
      {selected && index >= 0 && (
        <Sheet title="Предпросмотр" onClose={() => setSelected(null)} footer={
          <>
            <button type="button" className="nx-ghost" onClick={() => remove(selected)}>Убрать</button>
            <button type="button" className="nx-primary" onClick={() => setSelected(null)}>Готово</button>
          </>
        }>
          <div className="cxa-preview">
            <Preview file={selected} full />
            <strong>{selected.name}</strong><small>{fmtBytes(selected.size)}</small>
            {files.length > 1 && <div className="cxa-order">
              <button type="button" className="nx-icon-btn" disabled={index === 0} onClick={() => move(-1)} aria-label="Переместить влево"><ChevronLeft size={19} /></button>
              <span>{index + 1} из {files.length}</span>
              <button type="button" className="nx-icon-btn" disabled={index === files.length - 1} onClick={() => move(1)} aria-label="Переместить вправо"><ChevronRight size={19} /></button>
            </div>}
          </div>
        </Sheet>
      )}
    </div>
  );
}
