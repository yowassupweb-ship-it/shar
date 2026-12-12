/**
 * Публичный API фичи «Задачи»: календарь показывает задачи со сроком (taskEvents), поэтому ему нужны загрузка и стор.
 */
export { loadTasks, useTasks } from './api';
export type { Task, TaskList, Status, Priority } from './api';
export { isTaskEvent, taskEvents, taskIdOfEvent } from './calendar';
