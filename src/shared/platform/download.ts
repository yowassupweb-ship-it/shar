import type { MouseEvent } from 'react';

/**
 * Скачать файл. В приложении — силами окна (диалог «Сохранить как» с этим именем): ссылка <a download> на
 * /api/uploads уходит редиректом на хранилище (другой домен), браузер игнорирует download, а Electron уводил
 * переход во внешний браузер. В браузере — обычная ссылка со скачиванием.
 */
export async function downloadFile(url: string, name?: string): Promise<'saved' | 'started' | 'canceled' | 'failed'> {
  if (!url) return 'failed';
  const desktop = window.sharDesktop?.downloadFile;
  if (desktop) {
    try {
      const result = await desktop(new URL(url, window.location.href).href, name || '');
      return result?.saved ? 'saved' : result?.canceled ? 'canceled' : 'failed';
    } catch { return 'failed'; }
  }
  const link = document.createElement('a');
  link.href = url;
  if (name) link.download = name;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  return 'started';
}

/** Для <a href download>: в приложении перехватывает клик и качает через окно; в браузере ссылка работает сама. */
export function downloadOnClick(url: string, name?: string) {
  return (event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    if (!window.sharDesktop?.downloadFile) return;
    event.preventDefault();
    void downloadFile(url, name);
  };
}

/**
 * Скачать несколько файлов по отдельности. В приложении — в одну выбранную папку (спрашивают один раз); в браузере —
 * по очереди обычными ссылками (браузер может спросить разрешение на несколько загрузок).
 * Возвращает, сколько файлов ушло; null — человек отказался выбирать папку.
 */
export async function downloadMany(items: Array<{ url: string; name: string }>): Promise<{ saved: number; failed: number } | null> {
  const desktop = window.sharDesktop?.downloadFilesToFolder;
  if (desktop) {
    const res = await desktop(items.map((i) => ({ url: new URL(i.url, window.location.href).href, name: i.name })));
    return res.canceled ? null : { saved: res.saved, failed: res.failed };
  }
  for (const item of items) {
    downloadFile(item.url, item.name);
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return { saved: items.length, failed: 0 };
}
