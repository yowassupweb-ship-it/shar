/**
 * Публичный API фичи «Чаты» для остального приложения.
 *
 * Стор чатов заодно держит справочник людей (users) и текущего пользователя —
 * им пользуются задачи, календарь, файлы, почта. Другие фичи импортируют
 * только отсюда, не из внутренних файлов chat/.
 */
export {
  boot,
  shutdown,
  useChatStore,
  unreadChatsTotal,
  displayName,
  chatTitle,
  isFavorites,
  isMuted,
  isNotifications,
  isGroupChat,
  otherParticipant,
  lastActivity,
} from './store';
export { requestJump } from './jump';
export { sendText, openDocument } from './store';
export { createChat } from './actions';
export { copyImage } from './messageActions';
export { CopyIcon } from './messageIcons';
export { default as ForwardSheet, insertIntoOpenChat } from './ForwardSheet';
export { default as RichInput, type RichInputHandle } from './RichInput';
export type { ChatRow } from './store';
export { default as ChatFrame } from './frame/ChatFrame';
export { chatFrameOpen, setChatFrameOpen, toggleChatFrame, subscribeChatFrame } from './frame/prefs';
