import { useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react';
import type { AnyExtension } from '@tiptap/core';
import { createPortal } from 'react-dom';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { MoreVertical } from 'lucide-react';
import { Menu, MenuItem, type MenuAnchor } from '@/shared/ui/overlay';
import { useCompactLayout } from '@/shared/layout/policy';
import { markdownExtensions } from './extensions';
import {
  FmtBold, FmtBullets, FmtChecklist, FmtCode, FmtHeading1, FmtHeading2, FmtHeading3, FmtImage, FmtItalic,
  FmtLink, FmtNumbers, FmtParagraph, FmtQuote, FmtRedo, FmtStrike, FmtUndo,
} from './formatIcons';
import { fromEditorMarkdown, toEditorMarkdown } from './paragraphs';
import './visual.css';

/**
 * Визуальный редактор markdown: текст правится «как в обычном редакторе» — жирное, списки, заголовки видны сразу, без
 * разметки. Хранится по-прежнему markdown: значение приходит и уходит строкой, так что режимы «Правка» и «Код»
 * (исходный markdown) показывают одно и то же. Список по выделению нескольких строк делает пунктами все строки.
 *
 * Внешнее изменение значения (правка коллеги, возврат версии) подхватывается, пока человек не печатает.
 */

// Пустые строки Шара (каждая — свой зазор) переживают круг через редактор: см. toEditorMarkdown / fromEditorMarkdown.
const getMarkdown = (editor: Editor): string => fromEditorMarkdown((editor.storage as unknown as { markdown: { getMarkdown: () => string } }).markdown.getMarkdown());

export function VisualEditor({ value, onChange, placeholder, onBlur, uploadImage, onInsertFiles, editorRef, extraExtensions, extraTools, autoFocus, readOnly = false, showBar = true, allowTaskToggle = true, compactBarMount }: {
  value: string;
  onChange: (markdown: string) => void;
  placeholder?: string;
  onBlur?: () => void;
  /** Загрузить картинку и вернуть её адрес; без этого вставка картинок из буфера отключена. */
  uploadImage?: (file: File) => Promise<string>;
  /** Блоки конкретного редактора и вставка файлов из буфера, с диска и перетаскиванием. */
  extraExtensions?: AnyExtension[];
  editorRef?: Ref<Editor | null>;
  onInsertFiles?: (files: File[], position?: number) => void;
  /** Дополнительные кнопки панели (прикрепить файл и т. п.). */
  extraTools?: { key: string; title: string; icon: ReactNode; onClick: () => void }[];
  autoFocus?: boolean;
  /** Просмотр: текст нельзя править, панель скрыта, но вид и вёрстка те же, что в правке. */
  readOnly?: boolean;
  showBar?: boolean;
  /** Отмечать пункты чек-листа в просмотре. Выключают там, где у человека нет прав на правку материала. */
  allowTaskToggle?: boolean;
  /** Телефон: куда встроить кнопку форматирования вместо плавающей — узел в шапке заметки или задачи. */
  compactBarMount?: HTMLElement | null;
}) {
  const emitted = useRef(value);
  const upload = useRef(uploadImage);
  upload.current = uploadImage;
  const insertFiles = useRef(onInsertFiles);
  insertFiles.current = onInsertFiles;
  // Телефон: вся панель оформления прячется в вертикальное «…» — один значок вместо ряда кнопок.
  const compact = useCompactLayout();
  const [more, setMore] = useState<MenuAnchor | null>(null);

  const editor = useEditor({
    extensions: [...markdownExtensions(placeholder || ''), ...(extraExtensions ?? [])],
    content: toEditorMarkdown(value),
    autofocus: autoFocus ? 'end' : false,
    editable: !readOnly,
    editorProps: {
      attributes: { class: 'nve-content', 'aria-label': 'Текст', role: 'textbox', 'aria-multiline': 'true', 'aria-readonly': readOnly ? 'true' : 'false' },
      handleClick: (view, pos, event) => {
        // В просмотре ссылка открывается, как в обычном тексте.
        if (view.editable) return false;
        const target = event.target as HTMLElement;
        if (allowTaskToggle && target.closest('input[type="checkbox"]')) {
          // Чек-лист в просмотре: отмечаем пункт, как раньше в статье.
          const $pos = view.state.doc.resolve(pos);
          for (let depth = $pos.depth; depth >= 0; depth -= 1) {
            const node = $pos.node(depth);
            if (node.type.name === 'taskItem') {
              view.dispatch(view.state.tr.setNodeMarkup($pos.before(depth), undefined, { ...node.attrs, checked: !node.attrs.checked }));
              event.preventDefault();
              return true;
            }
          }
        }
        const link = target.closest('a');
        if (!link) return false;
        const href = link.getAttribute('href');
        if (href) window.open(href, '_blank', 'noopener');
        return true;
      },
      handlePaste: (view, event) => {
        if (!view.editable || !insert([...(event.clipboardData?.files ?? [])])) return false;
        event.preventDefault();
        return true;
      },
      handleDrop: (view, event) => {
        if (!view.editable || !event.dataTransfer?.files.length) return false;
        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        if (!insert([...event.dataTransfer.files], pos)) return false;
        event.preventDefault();
        return true;
      },
    },
    onUpdate: ({ editor: ed }) => {
      const md = getMarkdown(ed);
      emitted.current = md;
      onChange(md);
    },
    onBlur: () => onBlur?.(),
  });
  useImperativeHandle(editorRef, () => editor, [editor]);

  // Режим просмотра — та же вёрстка, только без правки и панели: переключаем без пересоздания редактора.
  useEffect(() => {
    if (editor && editor.isEditable !== !readOnly) editor.setEditable(!readOnly, false);
  }, [editor, readOnly]);

  function insert(files: File[], position?: number) {
    if (!files.length) return false;
    if (insertFiles.current) {
      insertFiles.current(files, position);
      return true;
    }
    const images = files.filter((f) => f.type.startsWith('image/'));
    if (!images.length || !upload.current) return false;
    void insertImages(images);
    return true;
  }

  async function insertImages(files: File[]) {
    if (!editor || !upload.current) return;
    for (const file of files) {
      try {
        const src = await upload.current(file);
        editor.chain().focus().setImage({ src, alt: file.name.replace(/\.[^.]+$/, '') }).run();
      } catch { /* ошибку загрузки показывает вызывающий */ }
    }
  }

  // Значение изменили снаружи (не мы): подставляем, сохраняя положение курсора, пока человек не печатает.
  useEffect(() => {
    if (!editor || value === emitted.current) return;
    if (editor.isFocused && getMarkdown(editor) !== value && document.activeElement?.closest('.nve')) {
      // Печатает прямо сейчас — внешнюю правку применяем, но курсор не теряем.
      const { from, to } = editor.state.selection;
      editor.commands.setContent(toEditorMarkdown(value), { emitUpdate: false });
      const max = editor.state.doc.content.size;
      editor.commands.setTextSelection({ from: Math.min(from, max), to: Math.min(to, max) });
    } else {
      editor.commands.setContent(toEditorMarkdown(value), { emitUpdate: false });
    }
    emitted.current = value;
  }, [value, editor]);

  const pickImage = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.multiple = true;
    input.onchange = () => { insert([...(input.files ?? [])]); };
    input.click();
  };

  if (!editor) return null;
  const btn = (title: string, icon: ReactNode, run: () => void, active?: boolean, disabled?: boolean) => (
    <button key={title} type="button" className="nx-icon-btn" title={title} aria-label={title} aria-pressed={active} disabled={disabled}
      onMouseDown={(e) => e.preventDefault()} onClick={run}>{icon}</button>
  );
  const menuBtn = (label: string, icon: ReactNode, run: () => void, disabled?: boolean) => (
    <MenuItem key={label} icon={icon} disabled={disabled}
      onSelect={() => { setMore(null); window.setTimeout(run, 0); }}>{label}</MenuItem>
  );
  const chain = () => editor.chain().focus();
  /** Выделили несколько строк одного абзаца (перенос строки) и жмём «Список»/«Цитата»: каждая строка — отдельный пункт. */
  const blockChain = () => editor.chain().focus().command(({ state, tr }) => {
    const { from, to, empty, $from, $to } = state.selection;
    if (empty) return true;
    const breaks: number[] = [];
    state.doc.nodesBetween($from.start(), $to.end(), (node, pos) => { if (node.type.name === 'hardBreak' && pos >= from - 1 && pos <= to) breaks.push(pos); });
    for (const pos of breaks.reverse()) { tr.delete(pos, pos + 1); tr.split(pos); }
    return true;
  });
  const setLink = () => {
    const prev = editor.getAttributes('link').href as string | undefined;
    const url = window.prompt('Адрес ссылки', prev || 'https://');
    if (url === null) return;
    if (url.trim() === '') chain().extendMarkRange('link').unsetLink().run();
    else chain().extendMarkRange('link').setLink({ href: url.trim() }).run();
  };

  const inHeader = compactBarMount !== undefined;
  const compactBar = showBar && !readOnly && compact ? (
      <div className="nve-bar-compact" data-in-header={inHeader && compactBarMount ? '' : undefined} role="toolbar" aria-label="Форматирование">
        <button type="button" className="nx-icon-btn" title="Форматирование" aria-label="Форматирование" aria-haspopup="menu" aria-expanded={Boolean(more)}
          onMouseDown={(e) => e.preventDefault()} onClick={(e) => setMore(more ? null : { element: e.currentTarget, align: 'end' })}>
          <MoreVertical size={inHeader ? 18 : 20} />
        </button>
        {more && (
          <Menu anchor={more} label="Форматирование" onClose={() => setMore(null)} tall>
            {menuBtn('Заголовок 1', <FmtHeading1 size={18} />, () => chain().toggleHeading({ level: 1 }).run())}
            {menuBtn('Заголовок 2', <FmtHeading2 size={18} />, () => chain().toggleHeading({ level: 2 }).run())}
            {menuBtn('Заголовок 3', <FmtHeading3 size={18} />, () => chain().toggleHeading({ level: 3 }).run())}
            {menuBtn('Обычный текст', <FmtParagraph size={18} />, () => chain().setParagraph().run())}
            <div className="nx-menu-sep" />
            {menuBtn('Жирный', <FmtBold size={18} />, () => chain().toggleBold().run())}
            {menuBtn('Курсив', <FmtItalic size={18} />, () => chain().toggleItalic().run())}
            {menuBtn('Зачёркнутый', <FmtStrike size={18} />, () => chain().toggleStrike().run())}
            {menuBtn('Код', <FmtCode size={18} />, () => chain().toggleCode().run())}
            <div className="nx-menu-sep" />
            {menuBtn('Чек-лист', <FmtChecklist size={18} />, () => blockChain().toggleTaskList().run())}
            {menuBtn('Список', <FmtBullets size={18} />, () => blockChain().toggleBulletList().run())}
            {menuBtn('Нумерованный список', <FmtNumbers size={18} />, () => blockChain().toggleOrderedList().run())}
            {menuBtn('Цитата', <FmtQuote size={18} />, () => blockChain().toggleBlockquote().run())}
            {menuBtn('Ссылка', <FmtLink size={18} />, setLink)}
            {(uploadImage || onInsertFiles) && menuBtn('Картинка', <FmtImage size={18} />, pickImage)}
            {extraTools && extraTools.length > 0 && <div className="nx-menu-sep" />}
            {extraTools?.map((t) => menuBtn(t.title, t.icon, t.onClick))}
            <div className="nx-menu-sep" />
            {menuBtn('Отменить', <FmtUndo size={18} />, () => chain().undo().run(), !editor.can().undo())}
            {menuBtn('Повторить', <FmtRedo size={18} />, () => chain().redo().run(), !editor.can().redo())}
          </Menu>
        )}
      </div>
  ) : null;

  return (
    <div className="nve" data-readonly={readOnly || undefined}>
      {compactBar && (inHeader ? (compactBarMount ? createPortal(compactBar, compactBarMount) : null) : compactBar)}
      {showBar && !readOnly && !compact && (
      <div className="nve-bar" role="toolbar" aria-label="Форматирование">
        {btn('Заголовок 1', <FmtHeading1 size={18} />, () => chain().toggleHeading({ level: 1 }).run(), editor.isActive('heading', { level: 1 }))}
        {btn('Заголовок 2', <FmtHeading2 size={18} />, () => chain().toggleHeading({ level: 2 }).run(), editor.isActive('heading', { level: 2 }))}
        {btn('Заголовок 3', <FmtHeading3 size={18} />, () => chain().toggleHeading({ level: 3 }).run(), editor.isActive('heading', { level: 3 }))}
        {btn('Обычный текст', <FmtParagraph size={18} />, () => chain().setParagraph().run(), editor.isActive('paragraph'))}
        <span className="nve-sep" aria-hidden="true" />
        {btn('Жирный (Ctrl+B)', <FmtBold size={18} />, () => chain().toggleBold().run(), editor.isActive('bold'))}
        {btn('Курсив (Ctrl+I)', <FmtItalic size={18} />, () => chain().toggleItalic().run(), editor.isActive('italic'))}
        {btn('Зачёркнутый', <FmtStrike size={18} />, () => chain().toggleStrike().run(), editor.isActive('strike'))}
        {btn('Код', <FmtCode size={18} />, () => chain().toggleCode().run(), editor.isActive('code'))}
        <span className="nve-sep" aria-hidden="true" />
        {btn('Чек-лист', <FmtChecklist size={18} />, () => blockChain().toggleTaskList().run(), editor.isActive('taskList'))}
        {btn('Список', <FmtBullets size={18} />, () => blockChain().toggleBulletList().run(), editor.isActive('bulletList'))}
        {btn('Нумерованный список', <FmtNumbers size={18} />, () => blockChain().toggleOrderedList().run(), editor.isActive('orderedList'))}
        {btn('Цитата', <FmtQuote size={18} />, () => blockChain().toggleBlockquote().run(), editor.isActive('blockquote'))}
        {btn('Ссылка', <FmtLink size={18} />, setLink, editor.isActive('link'))}
        {(uploadImage || onInsertFiles) && btn('Картинка', <FmtImage size={18} />, pickImage)}
        <span className="nve-sep" aria-hidden="true" />
        {btn('Отменить (Ctrl+Z)', <FmtUndo size={18} />, () => chain().undo().run(), false, !editor.can().undo())}
        {btn('Повторить (Ctrl+Shift+Z)', <FmtRedo size={18} />, () => chain().redo().run(), false, !editor.can().redo())}
        {extraTools && extraTools.length > 0 && <span className="nve-sep" aria-hidden="true" />}
        {extraTools?.map((t) => btn(t.title, t.icon, t.onClick))}
      </div>
      )}
      <EditorContent editor={editor} className="nve-page" />
    </div>
  );
}
