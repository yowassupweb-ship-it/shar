import { useImperativeHandle, useMemo, useRef, type ComponentProps, type Ref } from 'react';
import { Node, type Editor, type JSONContent } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import type { Transaction } from '@tiptap/pm/state';
import { Eye, GripVertical, X } from 'lucide-react';
import { FileGlyph, fmtBytes, kindOf } from '@/features/files';
import { uploadFileWithProgress, UploadError } from '@/shared/api/uploadFile';
import { VisualEditor } from '@/shared/markdown/VisualEditor';
import { insertBlocks } from '@/shared/markdown/paragraphs';
import { links } from '@/shared/navigation/routes';
import { showToast } from '@/shared/ui/Toast';
import type { TaskFile } from './attachments';
import './taskFile.css';

// Сохраняем обычную ссылку, доступную и в старом просмотре. Фрагмент отличает
// блок файла от ссылки в тексте. Для облака хранится только id, без адреса загрузки.
function fileHref(file: TaskFile) {
  const url = file.type === 'cloud' ? links.file(file.fileId) : file.url;
  return `${url}#shar-file=${file.size ?? ''}`;
}

function parseFile(el: HTMLElement): TaskFile | false {
  const match = el.getAttribute('href')?.match(/^(.+)#shar-file=(\d*)$/);
  const name = el.textContent;
  if (!match || !name) return false;
  const [, url, bytes] = match;
  const size = bytes ? Number(bytes) : undefined;
  if (/^\/api\/uploads\/[\w-]+(?:\.[\w-]+)?$/.test(url)) return { type: 'file', url, name, size };
  if (url.startsWith(links.file(''))) {
    const fileId = new URLSearchParams(url.split('?')[1]).get('file');
    if (fileId) return { type: 'cloud', fileId, name, size };
  }
  return false;
}

function FileCard({ node, extension, editor, deleteNode }: NodeViewProps) {
  const file = node.attrs.file as TaskFile;
  const meta = [file.type === 'cloud' && 'Файлы', fmtBytes(file.size)].filter(Boolean).join(' · ');
  return (
    <NodeViewWrapper className="ntd-file" contentEditable={false} onDoubleClick={(e: React.MouseEvent) => e.stopPropagation()}>
      <span className="ntd-file-grip" data-drag-handle="" title="Перетащить файл"><GripVertical size={16} /></span>
      <button type="button" className="ntd-file-open" title={file.name} aria-label={`Посмотреть «${file.name}»`}
        onClick={(e) => { e.stopPropagation(); extension.options.onPreview(file); }}>
        <FileGlyph name={file.name} kind={kindOf(file.name)} size="sm" />
        <span className="ntd-attachment-text"><b>{file.name}</b>{meta && <span>{meta}</span>}</span>
        <Eye size={16} aria-hidden="true" />
      </button>
      <button type="button" className="nx-icon-btn ntd-file-remove" aria-label={`Убрать «${file.name}» из текста`} title="Убрать из текста"
        onClick={(e) => { e.stopPropagation(); if (editor.isEditable) deleteNode(); }}><X size={15} /></button>
    </NodeViewWrapper>
  );
}

const TaskFileBlock = Node.create<{ onPreview: (file: TaskFile) => void }>({
  name: 'taskFile',
  group: 'block',
  atom: true,
  draggable: true,
  addAttributes: () => ({ file: { default: null, rendered: false } }),
  parseHTML() {
    return [{
      tag: 'a[href*="#shar-file="]', priority: 1000,
      getAttrs: (el) => {
        const file = parseFile(el);
        return file && { file };
      },
    }];
  },
  renderHTML({ node }) {
    const file = node.attrs.file as TaskFile;
    return ['a', { href: fileHref(file) }, file.name];
  },
  addNodeView: () => ReactNodeViewRenderer(FileCard),
  addStorage() {
    return {
      markdown: {
        serialize(state: { esc: (s: string) => string; write: (s: string) => void; closeBlock: (n: unknown) => void }, node: { attrs: { file: TaskFile } }) {
          const file = node.attrs.file;
          const name = state.esc(file.name.replace(/[\r\n]/g, ' ')).replace(/&/g, '&amp;').replace(/</g, '&lt;');
          state.write(`[${name}](${fileHref(file).replace(/\(/g, '%28').replace(/\)/g, '%29')})`);
          state.closeBlock(node);
        },
        parse: {},
      },
    };
  },
});

export interface TaskEditorHandle {
  insertCloud: (file: Extract<TaskFile, { type: 'cloud' }>) => void;
  upload: (files: File[]) => void;
}

type TaskEditorProps = ComponentProps<typeof VisualEditor> & {
  ref: Ref<TaskEditorHandle>;
  onPreview: (file: TaskFile) => void;
  onUploading: (delta: number) => void;
};

export default function TaskEditor({ ref, onPreview, onUploading, ...props }: TaskEditorProps) {
  const editorRef = useRef<Editor | null>(null);
  const extensions = useMemo(() => [TaskFileBlock.configure({ onPreview })], [onPreview]);

  async function upload(files: File[], position?: number, inlineImages = false) {
    const editor = editorRef.current;
    if (!editor?.isEditable || !files.length) return;
    // Пока идёт загрузка, человек может продолжить печатать или перевести курсор.
    let pos = position ?? editor.state.selection.from;
    const track = ({ transaction }: { transaction: Transaction }) => { pos = transaction.mapping.map(pos, -1); };
    editor.on('transaction', track);
    onUploading(1);
    try {
      const blocks: JSONContent[] = [];
      for (const file of files) {
        try {
          const { url } = await uploadFileWithProgress(file, () => {}, 'task');
          if (editor.isDestroyed) return;
          if (inlineImages && file.type.startsWith('image/')) {
            blocks.push({ type: 'image', attrs: { src: url, alt: file.name } });
          } else {
            blocks.push({ type: 'taskFile', attrs: { file: { type: 'file', name: file.name, size: file.size, url } } });
          }
        } catch (error) {
          showToast(error instanceof UploadError && error.status === 413 ? `«${file.name}» слишком большой` : `Не удалось загрузить «${file.name}»`, 'error');
        }
      }
      if (blocks.length && !editor.isDestroyed) insertBlocks(editor, pos, blocks);
    } finally {
      editor.off('transaction', track);
      onUploading(-1);
    }
  }

  useImperativeHandle(ref, () => ({
    upload,
    insertCloud(file) {
      const editor = editorRef.current;
      if (editor?.isEditable) insertBlocks(editor, editor.state.selection.from, [{ type: 'taskFile', attrs: { file } }]);
    },
  }));

  return <VisualEditor {...props} editorRef={editorRef} extraExtensions={extensions}
    onInsertFiles={(files, position) => void upload(files, position, true)} />;
}
