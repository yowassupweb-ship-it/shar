import type { CoreWork } from './api';

/** Официальное окно DeepSeek V4: 1 048 576 токенов. */
export const DEEPSEEK_V4_WINDOW = 1_048_576;

const DEEPSEEK_V4_MODELS = new Set(['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro']);

/**
 * Загрузка контекста выбранной модели.
 *
 * Для DeepSeek V4 окно известно (1M) и не зависит от того, что прислал провайдер: старый/чужой work
 * (например, от GPT) не должен превращать 1M в 258k. Для остальных моделей — только то, что реально
 * измерил агент; без замера размер окна не выдумываем.
 */
export function contextUsage(work?: CoreWork | null, deepseekModel?: string) {
  const tokens = work?.context_tokens;
  const knownDeepSeek = DEEPSEEK_V4_MODELS.has(deepseekModel ?? '');
  const capacity = knownDeepSeek ? DEEPSEEK_V4_WINDOW : work?.context_window;
  const share = tokens != null && tokens >= 0 && capacity && capacity > 0 ? Math.min(1, tokens / capacity) : null;
  const percent = share === null ? null : `${Math.round(share * 100)}%`;
  return { tokens, capacity, share, percent };
}
