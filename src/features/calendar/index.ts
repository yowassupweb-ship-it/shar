/**
 * Публичный API фичи «Календарь»: редактор события открывается из любого
 * раздела (карточка события в чате, напоминание из сообщения).
 */
export { EventEditorHost, openEventById, openReminderFromText } from './EditorHost';
export type { CalEvent } from './model';
export { MiniMonth } from './MonthViews';
export {
  addDays, addMinutes, colorVar, dayIso, dayLabel, hhmm, localIso, MONTHS, MONTHS_GEN, monthGrid, parseLocal, sameDay,
  startOfDay, startOfMonth, startOfWeek, WEEKDAYS, WEEKDAYS_FULL, weekdayIndex,
} from './model';
