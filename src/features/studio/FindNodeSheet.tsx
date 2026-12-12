import { useMemo, useRef, useState } from 'react';
import { File, FolderOpen, Image, Search, StickyNote, Type, ListChecks, Wand2 } from 'lucide-react';
import { Sheet } from '@/shared/ui/overlay';
import { SearchField } from '@/shared/ui/SearchField';
import { modelLabel } from '@/features/core';
import type { BoardNode } from './board';

const labelFor = {
  prompt: ['Промпт', Type], model: ['Модель', Wand2], image: ['Изображение', Image], note: ['Заметка', StickyNote],
  file: ['Файл', File], task: ['Задача', ListChecks], folder: ['Папка', FolderOpen],
} as const;

const normalize = (text: string) => text.toLowerCase().replaceAll('ё', 'е');

function nodeTitle(node: BoardNode): string {
  if (node.kind === 'prompt') return node.title || node.text;
  if (node.kind === 'model') return node.title || [modelLabel(node.model), node.prompt].filter(Boolean).join(' · ');
  if (node.kind === 'image') return node.label || '';
  if (node.kind === 'file' || node.kind === 'folder') return node.name;
  return node.title || '';
}

export function FindNodeSheet({ nodes, onOpen, onClose }: { nodes: BoardNode[]; onOpen: (id: string) => void; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const items = useMemo(() => {
    const words = normalize(query.trim()).split(/\s+/).filter(Boolean);
    return nodes.map((node) => ({ node, title: nodeTitle(node).replace(/\s+/g, ' ').trim() }))
      .filter(({ node, title }) => {
        const detail = node.kind === 'prompt' ? node.text : node.kind === 'note' ? node.snippet : '';
        const match = normalize(`${labelFor[node.kind][0]} ${title} ${detail || ''}`);
        return words.every((word) => match.includes(word));
      });
  }, [nodes, query]);

  return (
    <Sheet title="Блоки на доске" onClose={onClose}>
      <div className="nst-find">
        <SearchField value={query} onChange={setQuery} label="Поиск по блокам" placeholder="Название, промпт или тип блока" autoFocus
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') { event.preventDefault(); list.current?.querySelector('button')?.focus(); }
            if (event.key === 'Enter' && items[0] && !event.nativeEvent.isComposing) onOpen(items[0].node.id);
          }} />
        {items.length ? (
          <div ref={list} className="nst-entitylist" onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            const target = event.target as HTMLButtonElement;
            const next = event.key === 'ArrowUp' ? target.previousElementSibling : target.nextElementSibling;
            if (next instanceof HTMLButtonElement) { event.preventDefault(); next.focus(); }
          }}>
            {items.map(({ node, title }) => {
              const [kind, Icon] = labelFor[node.kind];
              return (
                <button key={node.id} type="button" onClick={() => onOpen(node.id)}>
                  <span className="nst-entityicon"><Icon size={16} aria-hidden="true" /></span>
                  <span><b>{title || kind}</b>{title && <small>{kind}</small>}</span>
                </button>
              );
            })}
          </div>
        ) : <p className="nst-find-empty" role="status"><Search size={16} aria-hidden="true" />{nodes.length ? 'Блоки не найдены' : 'На доске пока нет блоков'}</p>}
      </div>
    </Sheet>
  );
}
