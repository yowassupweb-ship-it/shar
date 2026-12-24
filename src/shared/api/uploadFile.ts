export interface UploadResult {
  url: string;
  filename: string;
  key: string;
  size: number;
  storage?: string;
}

/** Ошибка загрузки с кодом ответа: по нему отличаем «слишком большой» от сбоя сети. */
export class UploadError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'UploadError';
  }
}

export function uploadFileWithProgress(
  file: File,
  onProgress: (progress: number) => void,
  origin: 'chat' | 'task' = 'chat',
): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    // origin=chat: сервер запоминает такие загрузки и сам убирает те, что так и
    // не попали в сообщение (черновик бросили, вкладку закрыли).
    // Сырое тело вместо multipart: файл идёт потоком в S3/на диск, без ограничения размера.
    xhr.open('POST', `/api/upload/raw?origin=${origin}&name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');

    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      const pct = Math.round((event.loaded / event.total) * 100);
      onProgress(Math.max(0, Math.min(99, pct)));
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const result: UploadResult = JSON.parse(xhr.responseText);
          onProgress(100);
          resolve(result);
        } catch {
          reject(new Error('Invalid upload response'));
        }
      } else {
        let detail = '';
        try {
          const body = JSON.parse(xhr.responseText) as { detail?: unknown; error?: unknown };
          detail = typeof body.detail === 'string' ? body.detail : typeof body.error === 'string' ? body.error : '';
        } catch { /* не JSON — оставляем код */ }
        reject(new UploadError(detail || `Upload failed: ${xhr.status}`, xhr.status));
      }
    };

    xhr.onerror = () => reject(new UploadError('Upload network error'));
    xhr.onabort = () => reject(new UploadError('Upload aborted'));

    xhr.send(file);
  });
}
