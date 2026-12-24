import { downloadOnClick } from '@/shared/platform/download';
import { Sheet } from './overlay';
import { VideoPlayer } from './VideoPlayer';

export function VideoSheet({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  return (
    <Sheet title={name} onClose={onClose} wide
      footer={<a className="nx-primary" href={url} download={name} onClick={downloadOnClick(url, name)}>Скачать</a>}>
      <VideoPlayer src={url} name={name} />
    </Sheet>
  );
}
