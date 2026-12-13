/**
 * Публичный API «Офиса» для остального приложения: просмотр вложений (панель чата) и открытие в редакторе.
 * Тяжёлые части (pdf.js, редакторы) подгружаются отдельными кусками.
 */
import { lazy } from 'react';

export const DocPanel = lazy(() => import('./viewer/DocPanel'));
export { default as DocModal } from './viewer/DocModal';
export { viewKindOf, canOpenInEditor, type FileRef, type ViewKind } from './viewer/kinds';
export { openInEditor } from './viewer/openInEditor';
export { diffLines, diffStats, type DiffLine } from './lib/diff';

// Общие части «Офиса», которыми пользуются задачи, контакты, «Ядро» и поиск.
export { KindIcon } from './KindIcon';
export { KINDS, KIND_LIST } from './kinds';
export { CommentsPanel } from './CommentsPanel';
export { useCommentSource } from './useComments';
export type { Comment, CommentAnchor } from './types';
export { PeoplePicker, PersonLabel, type PickTarget } from './PeoplePicker';
export { workspaceApi, type RecentNote } from './api';
export { parseTabs } from './lib/noteTabs';
