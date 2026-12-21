/** Палитра цветов комментариев: одна на задачи и «Офис». Жёлтый — прежний цвет по умолчанию. */

export type CommentColor = 'yellow' | 'blue' | 'green' | 'orange' | 'pink' | 'purple';

export interface CommentColorDef {
  id: CommentColor;
  label: string;
  hex: string;
}

export const COMMENT_COLORS: CommentColorDef[] = [
  { id: 'yellow', label: 'Жёлтый', hex: '#f5c518' },
  { id: 'blue', label: 'Синий', hex: '#4da3ff' },
  { id: 'green', label: 'Зелёный', hex: '#34c759' },
  { id: 'orange', label: 'Оранжевый', hex: '#ff9f0a' },
  { id: 'pink', label: 'Розовый', hex: '#ff5fa2' },
  { id: 'purple', label: 'Фиолетовый', hex: '#a78bfa' },
];

export const DEFAULT_COMMENT_COLOR: CommentColor = 'yellow';

export function commentColor(value: unknown): CommentColor {
  const id = String(value || '').toLowerCase();
  return COMMENT_COLORS.some((c) => c.id === id) ? (id as CommentColor) : DEFAULT_COMMENT_COLOR;
}

export function commentColorHex(value: unknown): string {
  return (COMMENT_COLORS.find((c) => c.id === commentColor(value)) || COMMENT_COLORS[0]).hex;
}
