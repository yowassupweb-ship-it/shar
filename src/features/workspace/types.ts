import type { LiveStart } from './live/channel';
import type { CommentColor } from './commentColors';

/** Материалы рабочего пространства: заметки, документы, таблицы, презентации. */

export type Kind = 'note' | 'document' | 'table' | 'presentation';
export type AccessLevel = 'private' | 'all';
export type AccessMode = 'edit' | 'view';
export type Role = 'owner' | 'edit' | 'view';

export type NoteColor = 'default' | 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'purple' | 'gray';

export interface Item {
  id: string;
  kind: Kind;
  title: string;
  pinned: boolean;
  isTemplate: boolean;
  /** Служебные поля вида: у заметки — цветная метка. */
  meta: { color?: NoteColor } & Record<string, unknown>;
  ownerId: string;
  ownerName: string;
  accessLevel: AccessLevel;
  accessMode: AccessMode;
  /** Делиться материалом могут и те, кому он открыт на правку (по умолчанию да; выключает владелец). */
  shareAllowed?: boolean;
  createdAt: string;
  updatedAt: string;
  sizeBytes: number;
  snippet: string;
  /** Права текущего человека (считает сервер). */
  isOwner: boolean;
  canEdit: boolean;
  /** Удалить в корзину: автор, владелец папки, где лежит материал, и право «Перемещение и редактирование» на неё. */
  canDelete?: boolean;
  role: Role | null;
  /** Только у карточки (GET /items/{id}); в списке содержимого нет. */
  content?: string;
  /** Материал ещё не открывали (выделяется в списке). */
  isNew?: boolean;
  /** Своя папка, куда человек положил материал; у каждого своя раскладка. */
  folderId?: string | null;
  /** Место материала в папке (ручной порядок); null — в конце, по дате. */
  folderPosition?: number | null;
  /** Место в ручном порядке вне папок (нет — материал ещё не расставляли, он выше расставленных). */
  rootPosition?: number | null;
  /** Кто сейчас в материале (кроме смотрящего) — аватарки на строке списка. */
  viewers?: Viewer[];
  /** Открытые ветки комментариев; unanswered — на которые ещё никто не ответил. Нет — комментариев нет. */
  comments?: { open: number; unanswered: number; resolved?: number };
  /** Документ и таблица (GET /items/{id}): совместная правка — с какой версии журнала содержимое и что после неё. */
  live?: LiveStart;
}

/** Папка «Офиса» — личная: раскладывает материалы только для её владельца. Папки вкладываются друг в друга. */
export interface Folder {
  id: string;
  parentId: string | null;
  title: string;
  createdAt: string;
  /** Ручной порядок среди соседей; null — после упорядоченных, по названию. */
  position?: number | null;
  /** Сколько материалов каждого вида лежит прямо в папке (считает сервер, с учётом прав). */
  counts?: Partial<Record<Kind, number>>;
  ownerId?: string;
  /** Владелец чужой папки, открытой вам (у своих — пусто). */
  ownerName?: string;
  /** owner — своя; иначе папка открыта вам с этим правом (FolderRole). */
  role?: 'owner' | FolderRole;
  /** Своя папка: скольким людям и отделам она открыта. */
  shares?: number;
}

/** Право на открытую папку: просмотр; правка документов; перемещение и правка — ещё перекладывать материалы и
 *  папки внутри ветки, заводить папки и класть туда свои материалы. У материалов — только view и edit. */
export type FolderRole = 'view' | 'edit' | 'move';

export interface ShareEntry { userId: string; role: FolderRole; name: string }
/** Доступ, выданный отделу: его сотрудники (и подразделов) получают материал в свой «Офис» сразу. */
export interface DeptShareEntry { departmentId: string; role: FolderRole; name: string; members: number }
/** Доступ, пришедший от папки выше: действует, но снимается в той папке, где выдан. */
export interface InheritedShare { kind: 'user' | 'department'; id: string; name: string; role: FolderRole; members?: number; folderId: string; folderTitle: string }
export interface SharesState { shares: ShareEntry[]; departments: DeptShareEntry[]; inherited?: InheritedShare[] }
export interface LinkEntry { token: string; mode: 'view' | 'edit'; createdAt: string; lastUsedAt: string | null }

/** Материал, открытый по ссылке: без прав на другие материалы и без владельца. */
export interface SharedItem {
  id: string;
  kind: Kind;
  title: string;
  content: string;
  meta: Item['meta'];
  updatedAt: string;
}

/** Кто сейчас в материале (присутствие, как в Google Docs). */
export interface Viewer { userId: string; name: string; avatar: string; editing: boolean }

/** Строка истории версий: состояние материала до очередной правки и кто его сохранил. */
/** Версия — состояние материала: кто его сделал (savedBy) и как (savedVia: '' — сам, иначе «агент «…»»). */
export interface VersionRow { id: string; title: string; label: string; size: number; createdAt: string; savedBy: string; savedByName: string; savedVia?: string }
export interface VersionsState {
  versions: VersionRow[];
  /** Нынешнее состояние: когда, кем и как сохранено последний раз. */
  current: { updatedAt: string; title: string; savedBy: string; savedByName: string; savedVia?: string };
  canRestore: boolean;
}

/** К чему привязан комментарий: документ — выделенный текст, таблица — ячейка листа. */
export type CommentAnchor = { kind: 'text'; quote: string; color?: CommentColor } | { kind: 'cell'; sheet: string; cell: string; color?: CommentColor };
/** Привязка, которую принимает создание комментария: цвет можно выбрать и без выделенного текста. */
export type CommentAnchorInput = CommentAnchor | { color?: CommentColor };
/** У ответа в ветке — кому он: человек и начало его сообщения (в обсуждении нескольких людей видно, кто кому отвечает). */
export type ReplyRef = { kind: 'reply'; to: string; name: string; quote: string };

/** Комментарий верхнего уровня (ветка, parentId = null) или ответ в ветке. */
export interface Comment {
  id: string;
  parentId: string | null;
  body: string;
  anchor: CommentAnchor | ReplyRef | Record<string, never>;
  /** Цвет комментария (жёлтый по умолчанию, если поле пустое). */
  color?: CommentColor;
  authorId: string;
  authorName: string;
  authorAvatar: string;
  resolved: boolean;
  resolvedByName: string;
  createdAt: string;
  updatedAt: string;
}

/** Материал в корзине «Офиса»: лежит TrashState.days дней с удаления, потом стирается сам. */
export interface TrashItem {
  id: string;
  kind: Kind;
  title: string;
  snippet: string;
  ownerId: string;
  ownerName: string;
  isOwner: boolean;
  deletedAt: string;
  deletedBy: string;
  deletedByName: string;
  /** Когда сотрётся окончательно. */
  purgeAt: string;
  /** Стереть навсегда сейчас может автор или владелец папки, где материал лежал. */
  canPurge: boolean;
}
export interface TrashState { items: TrashItem[]; days: number; ready: boolean }
