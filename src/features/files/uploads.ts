import { create } from 'zustand';
import { showToast } from '@/shared/ui/Toast';
import { myId, patchFolderCache, registerUpload, type CloudFile } from './api';

export interface Transfer {
  id: string;
  name: string;
  folder: string;
  size: number;
  pct: number;
  state: 'waiting' | 'sending' | 'saving' | 'done' | 'error';
}

interface Batch {
  user: string;
  items: Transfer[];
  saved?: { folderId: string | null; file: CloudFile };
}

export const pending = (t: Transfer) => t.state !== 'done' && t.state !== 'error';
// Очередь переживает смену раздела. В состоянии интерфейса нет самих File.
export const useTransfers = create<Batch>(() => ({ user: '', items: [] }));
let timer = 0;
export function dismissTransfers() {
  if (useTransfers.getState().items.some(pending)) return;
  window.clearTimeout(timer);
  useTransfers.setState({ items: [], saved: undefined });
}

export async function uploadFiles(list: FileList | File[], folderId: string | null, folder: string) {
  const files = Array.from(list).filter((f) => f.size > 0);
  if (!files.length) {
    if (list.length) showToast('Не удалось прочитать файлы. Выберите непустые файлы.', 'error');
    return;
  }
  const user = myId();
  const items: Transfer[] = files.map(({ name, size }) => ({
    id: crypto.randomUUID(), name, size, folder, pct: 0, state: 'waiting',
  }));
  window.clearTimeout(timer);
  useTransfers.setState((s) => s.user === user && s.items.some(pending)
    ? { items: [...s.items, ...items] }
    : { user, items, saved: undefined });
  const update = (id: string, state: Transfer['state'], pct: number, file?: CloudFile) => {
    useTransfers.setState((s) => s.user !== user ? s : {
      items: s.items.map((t) => t.id === id ? { ...t, state, pct } : t),
      saved: file ? { folderId, file } : s.saved,
    });
  };
  const loader = import('@/shared/api/uploadFile');
  let next = 0;
  // Два одновременных запроса на партию. Передача байтов и запись в папку — отдельные этапы.
  const worker = async () => {
    while (next < files.length) {
      const index = next++;
      const { id } = items[index];
      try {
        const { uploadFileWithProgress } = await loader;
        if (myId() !== user) throw new Error();
        update(id, 'sending', 0);
        const result = await uploadFileWithProgress(files[index], (pct) => update(id, pct === 100 ? 'saving' : 'sending', pct));
        if (myId() !== user) throw new Error();
        const file = await registerUpload(files[index], result, folderId);
        if (myId() !== user) throw new Error();
        patchFolderCache(folderId, (d) => ({ ...d, files: [file, ...d.files.filter((f) => f.id !== file.id)] }));
        update(id, 'done', 100, file);
      } catch {
        update(id, 'error', 0);
      }
    }
  };
  await Promise.all([worker(), worker()]);
  const batch = useTransfers.getState();
  if (batch.user !== user || batch.items.some(pending)) return;
  const failed = batch.items.filter((t) => t.state === 'error');
  // В самом разделе ошибки уже видны в строке загрузки.
  if (failed.length && user === myId() && !document.querySelector('.nf-transfer')) {
    showToast(`Не загружено: ${failed.length}. Проверьте связь и попробуйте ещё раз.`, 'error');
  }
  timer = window.setTimeout(dismissTransfers, failed.length ? 8500 : 2800);
}
