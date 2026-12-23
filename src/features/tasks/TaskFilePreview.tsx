import { lazy, Suspense, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { fileUrl, getFile, kindOf, type CloudFile } from '@/features/files';
import { DocModal } from '@/features/workspace';
import { downloadOnClick } from '@/shared/platform/download';
import { overlayRoot, Sheet, useEscape } from '@/shared/ui/overlay';
import { Spinner } from '@/shared/ui/Spinner';
import type { TaskFile } from './attachments';

const ImageViewer = lazy(() => import('@/shared/ui/ImageViewer'));

export default function TaskFilePreview({ file, onClose }: { file: TaskFile; onClose: () => void }) {
  const [cloud, setCloud] = useState<CloudFile | null>();
  useEffect(() => {
    if (file.type !== 'cloud') return;
    let active = true;
    void getFile(file.fileId).then((result) => { if (active) setCloud(result); });
    return () => { active = false; };
  }, [file]);
  const loading = file.type === 'cloud' && cloud === undefined;
  useEscape(onClose, !loading);

  if (loading) return createPortal(
    <div className="dmod" role="dialog" aria-modal="true" aria-label={file.name} onClick={onClose}><Spinner size={24} label="Открываю файл" /></div>,
    overlayRoot() ?? document.body,
  );
  const url = fileUrl(file.type === 'file' ? file.url : cloud?.url || '');
  if (!url || !/^(?:\/api\/uploads\/|https?:\/\/)/i.test(url)) {
    return <Sheet title={file.name} onClose={onClose}><p role="alert">Файл недоступен. Проверьте подключение и права доступа.</p></Sheet>;
  }
  const name = cloud?.name || file.name;
  const source = { name, url, size: cloud?.size ?? file.size ?? undefined };
  const kind = kindOf(name, cloud?.fileType, cloud?.mimeType);
  if (kind === 'image' || (file.type === 'file' && file.image)) {
    return <Suspense fallback={<Spinner size={20} label="Открываю изображение" />}><ImageViewer items={[source]} start={0} onClose={onClose} /></Suspense>;
  }
  if (kind === 'audio' || kind === 'video') {
    return (
      <Sheet title={name} onClose={onClose} wide={kind === 'video'}
        footer={<a className="nx-primary" href={url} download={name} onClick={downloadOnClick(url, name)}>Скачать</a>}>
        {kind === 'video' ? <video controls playsInline src={url} style={{ width: '100%', maxHeight: '65vh' }} /> : <audio controls src={url} style={{ width: '100%' }} />}
      </Sheet>
    );
  }
  return createPortal(<DocModal file={source} onClose={onClose} />, overlayRoot() ?? document.body);
}
