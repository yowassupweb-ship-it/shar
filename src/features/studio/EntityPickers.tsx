import { useEffect, useState } from 'react';
import { ChevronLeft, FolderOpen, FolderKanban, ListChecks } from 'lucide-react';
import { FileGlyph, kindOf, loadFolder, type CloudFile, type CloudFolder } from '@/features/files';
import { loadTasks, useTasks, type Task } from '@/features/tasks';
import { Sheet } from '@/shared/ui/overlay';
import { SearchField } from '@/shared/ui/SearchField';
import { Select } from '@/shared/ui/Select';

export function FilePicker({ folderOnly, onClose, onFile, onFolder }: {
  folderOnly: boolean;
  onClose: () => void;
  onFile: (file: CloudFile) => void;
  onFolder: (id: string, name: string) => void;
}) {
  const [folderId, setFolderId] = useState<string | null>(null);
  const [trail, setTrail] = useState<Array<{ id: string | null; name: string }>>([{ id: null, name: 'Файлы' }]);
  const [data, setData] = useState<{ folders: CloudFolder[]; files: CloudFile[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    loadFolder(folderId, { force: true })
      .then((d) => { if (alive) setData(d); })
      .catch(() => { if (alive) setData({ folders: [], files: [] }); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [folderId]);

  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const match = (name: string) => words.every((w) => name.toLowerCase().includes(w));
  const folders = (data?.folders ?? []).filter((f) => match(f.name));
  const files = folderOnly ? [] : (data?.files ?? []).filter((f) => match(f.name));
  const current = trail[trail.length - 1];
  const enter = (folder: CloudFolder) => { setTrail((t) => [...t, { id: folder.id, name: folder.name }]); setFolderId(folder.id); setQ(''); };
  const back = () => { const next = trail.slice(0, -1); setTrail(next); setFolderId(next[next.length - 1]?.id ?? null); setQ(''); };

  return (
    <Sheet title={folderOnly ? 'Выберите папку' : 'Выберите файл'} onClose={onClose}
      footer={(<><span style={{ flex: 1 }} /><button type="button" className="nx-primary" onClick={onClose}>Закрыть</button></>)}>
      <div className="nst-entitypick">
        <div className="nst-entitybar">
          {trail.length > 1 && <button type="button" className="nst-entityback" aria-label="Наверх" onClick={back}><ChevronLeft size={15} /></button>}
          {current.id !== null && <b title={current.name}>{current.name}</b>}
          <SearchField value={q} onChange={setQ} placeholder="Поиск файлов и папок" label="Поиск по файлам" />
        </div>
        {loading && !data ? <p className="nst-hint">Загружаю…</p> : (
          <div className="nst-entitylist">
            {folders.map((folder) => (
              <button key={folder.id} type="button" onClick={() => enter(folder)}>
                <span className="nst-entityicon"><FolderOpen size={16} /></span>
                <span><b>{folder.name}</b><small>папка{folder.fileCount ? ` · ${folder.fileCount} файлов` : ''}</small></span>
              </button>
            ))}
            {files.map((file) => {
              const kind = kindOf(file.name, file.fileType, file.mimeType);
              return (
                <button key={file.id} type="button" onClick={() => onFile(file)}>
                  <FileGlyph name={file.name} kind={kind} size="sm" />
                  <span><b>{file.name}</b><small>{kind}</small></span>
                </button>
              );
            })}
            {!folders.length && !files.length && <p className="nst-hint">Ничего не нашлось.</p>}
          </div>
        )}
        {folderOnly && folderId && (
          <button type="button" className="nx-primary nst-entityadd" onClick={() => onFolder(folderId, current.name)}>
            <FolderOpen size={14} /> Добавить папку «{current.name}»
          </button>
        )}
      </div>
    </Sheet>
  );
}

const TASK_STATUS_LABEL: Record<string, string> = {
  pending: 'в ожидании', 'in-progress': 'в работе', review: 'на проверке', approval: 'на согласовании',
  approved: 'согласовано', stuck: 'застряла', cancelled: 'отменена', todo: 'к выполнению',
};
const TASK_PRIORITY_LABEL: Record<string, string> = { high: 'высокий', medium: 'обычный', low: 'низкий' };

export function TaskPicker({ folderOnly, onClose, onTask, onFolder }: {
  folderOnly: boolean;
  onClose: () => void;
  onTask: (task: Task) => void;
  onFolder: (id: string, name: string, count: number) => void;
}) {
  const tasks = useTasks((s) => s.tasks);
  const lists = useTasks((s) => s.lists);
  const phase = useTasks((s) => s.phase);
  const [q, setQ] = useState('');
  const [listId, setListId] = useState('all');

  useEffect(() => { if (phase !== 'ready') void loadTasks(); }, [phase]);

  const all = Object.values(tasks).filter((t) => !t.archived);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = all.filter((t) => {
    if (listId !== 'all' && String(t.listId || '') !== listId) return false;
    return words.every((w) => t.title.toLowerCase().includes(w));
  }).sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt));
  const countFor = (id: string) => all.filter((t) => String(t.listId || '') === id).length;

  return (
    <Sheet title={folderOnly ? 'Выберите папку задач' : 'Выберите задачу'} onClose={onClose}
      footer={(<><span style={{ flex: 1 }} /><button type="button" className="nx-primary" onClick={onClose}>Закрыть</button></>)}>
      <div className="nst-entitypick">
        <div className="nst-entitybar">
          <SearchField value={q} onChange={setQ} placeholder="Поиск задач" label="Поиск по задачам" />
        </div>
        {folderOnly ? (
          <div className="nst-entitylist">
            {lists.map((list) => (
              <button key={list.id} type="button" onClick={() => onFolder(list.id, list.name, countFor(list.id))}>
                <span className="nst-entityicon"><FolderKanban size={16} /></span>
                <span><b>{list.name}</b><small>папка · {countFor(list.id)}</small></span>
              </button>
            ))}
            {!lists.length && <p className="nst-hint">Папок задач пока нет.</p>}
          </div>
        ) : (
          <>
            <Select label="Папка задач Шара" value={listId} onChange={setListId}
              groups={[{ options: [{ value: 'all', label: 'Все задачи' }, ...lists.map((l) => ({ value: l.id, label: l.name }))] }]} />
            {phase === 'loading' && !all.length ? <p className="nst-hint">Загружаю задачи…</p> : (
              <div className="nst-entitylist">
                {shown.map((task) => (
                  <button key={task.id} type="button" onClick={() => onTask(task)}>
                    <span className="nst-entityicon"><ListChecks size={16} /></span>
                    <span><b>{task.title}</b><small>{[TASK_STATUS_LABEL[task.status || ''] || task.status, TASK_PRIORITY_LABEL[task.priority || ''] || task.priority].filter(Boolean).join(' · ') || 'задача'}</small></span>
                  </button>
                ))}
                {!shown.length && <p className="nst-hint">Ничего не нашлось.</p>}
              </div>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
