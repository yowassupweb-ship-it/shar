import { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Folder } from 'lucide-react';
import { FileGlyph, fileUrl, fmtBytes, kindOf, loadFolder, type CloudFile } from '@/features/files';
import { Sheet } from '@/shared/ui/overlay';
import { SearchField } from '@/shared/ui/SearchField';
import { Spinner } from '@/shared/ui/Spinner';

/** В черновик попадают обычные файлы. Никаких изменений доступа к оригиналу. */
export default function CloudAttachments({ limit, onAdd, onClose }: {
  limit: number; onAdd: (files: File[]) => void; onClose: () => void;
}) {
  const [trail, setTrail] = useState<{ id: string; name: string }[]>([]);
  const current = trail.at(-1);
  const [folder, setFolder] = useState<Awaited<ReturnType<typeof loadFolder>> | null>(null);
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState<CloudFile[]>([]);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    let active = true;
    setError('');
    setFolder(null);
    setSearch('');
    void loadFolder(current?.id ?? null).then((data) => {
      if (active) setFolder(data);
    }).catch(() => { if (active) setError('Не удалось открыть папку'); });
    return () => { active = false; };
  }, [current?.id, retry]);

  const matches = (entry: { name: string }) => entry.name.toLowerCase().includes(search.trim().toLowerCase());
  const folders = folder?.folders.filter(matches) ?? [];
  const files = folder?.files.filter(matches) ?? [];
  const attach = async () => {
    if (busy || !picked.length) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const local: File[] = [];
      for (const file of picked) {
        const response = await fetch(fileUrl(file.url), { signal: controller.signal });
        if (!response.ok) throw new Error();
        const data = await response.blob();
        if (!data.size) throw new Error();
        local.push(new File([data], file.name, { type: file.mimeType || data.type }));
      }
      if (!controller.signal.aborted) { onAdd(local); onClose(); }
    } catch {
      if (!controller.signal.aborted) { setError('Не удалось прикрепить файлы. Попробуйте ещё раз.'); setBusy(false); }
    }
  };
  return (
    <Sheet title="Файлы Шара" onClose={() => { request.current?.abort(); onClose(); }} footer={
      <button type="button" className="nx-primary" disabled={busy || !picked.length} onClick={attach}>
        {busy ? 'Загрузка…' : picked.length ? `Прикрепить · ${picked.length}` : 'Прикрепить'}
      </button>
    }>
      <div className="cxa-cloud">
        {current && <button type="button" className="cxa-back" onClick={() => setTrail(trail.slice(0, -1))}><ChevronLeft size={17} />{current.name}</button>}
        <SearchField value={search} onChange={setSearch} placeholder="Поиск в папке" />
        {picked.length > 0 && <div className="cxa-summary"><span>Выбрано {picked.length} из {limit} · {fmtBytes(picked.reduce((n, f) => n + f.size, 0))}</span>
          <button type="button" disabled={busy} onClick={() => setPicked([])}>Сбросить</button>
        </div>}
        {error && <div role="alert">{error} {!folder && <button type="button" className="nx-ghost" onClick={() => setRetry(retry + 1)}>Повторить</button>}</div>}
        {!folder && !error && <Spinner size={20} />}
        {folders.map((f) => <button type="button" key={f.id} className="cxa-entry" disabled={busy} onClick={() => setTrail([...trail, f])}>
          <Folder size={23} strokeWidth={1.6} /><span>{f.name}</span><ChevronRight size={16} />
        </button>)}
        {files.map((f) => {
          const selected = picked.some((item) => item.id === f.id);
          return <button type="button" className="cxa-entry" key={f.id} aria-pressed={selected}
            disabled={busy || (!selected && picked.length >= limit)}
            onClick={() => setPicked(selected ? picked.filter((item) => item.id !== f.id) : [...picked, f])}>
            <FileGlyph name={f.name} kind={kindOf(f.name, f.fileType, f.mimeType)} size="sm" />
            <span>{f.name}<small>{fmtBytes(f.size)}</small></span>{selected && <Check size={18} />}
          </button>;
        })}
        {folder && !folders.length && !files.length && <p>{search ? 'Ничего не найдено' : 'Папка пуста'}</p>}
      </div>
    </Sheet>
  );
}
