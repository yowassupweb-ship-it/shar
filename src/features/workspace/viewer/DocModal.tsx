import { Suspense, useEffect } from 'react';
import { Spinner } from '@/shared/ui/Spinner';
import DocPanel from './DocPanel';
import type { FileRef } from './kinds';
import './docModal.css';

/**
 * Просмотр документа — модальным окном по центру, а не панелью сбоку.
 *
 * Раньше в чате документ открывался второй колонкой справа: на телефоне она
 * съедала половину переписки, а на компьютере человек терял место для чата.
 * Теперь это отдельное окно с затемнением — и на телефоне, и на компьютере;
 * на телефоне оно занимает весь экран. Esc, крестик и клик мимо закрывают.
 */
export default function DocModal({ file, onClose }: { file: FileRef; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="dmod"
      role="dialog"
      aria-modal="true"
      aria-label={`Просмотр: ${file.name}`}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="dmod-card">
        <Suspense fallback={<div className="dmod-loading"><Spinner size={24} label="Открываю" /></div>}>
          <DocPanel file={file} onClose={onClose} />
        </Suspense>
      </div>
    </div>
  );
}
