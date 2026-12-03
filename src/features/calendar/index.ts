/**
 * Публичный API фичи «Календарь»: редактор события открывается из любого
 * раздела (карточка события в чате, напоминание из сообщения).
 */
export { EventEditorHost, openEventById, openReminderFromText } from './EditorHost';
export type { CalEvent } from './model';
export { addDays, dayIso, MONTHS, monthGrid, parseLocal, startOfWeek, WEEKDAYS } from './model';
