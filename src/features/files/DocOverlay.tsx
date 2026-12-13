import { DocModal, type FileRef } from '@/features/workspace';

/**
 * Просмотр документа в «Файлах» — то же модальное окно, что и в чате.
 * На телефоне занимает весь экран, на компьютере — по центру с полями.
 * Закрыть: Esc, крестик или клик мимо окна.
 */
export function DocOverlay({ file, onClose }: { file: FileRef; onClose: () => void }) {
  return <DocModal file={file} onClose={onClose} />;
}
