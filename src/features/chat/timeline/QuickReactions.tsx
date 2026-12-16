import { useLayoutEffect, useRef, type MouseEvent } from 'react';
import { Plus } from 'lucide-react';
import { getAppleEmojiUrl } from '@/shared/emoji/appleEmoji';
import { motion } from '../motion/chatMotion';

/**
 * Ряд быстрых реакций в меню сообщения. Появление — той же «каплей», что в демо:
 * панель раскрывается из края, значки всплывают по очереди.
 */
export function QuickReactions({ emojis, mine, origin, expanded, onPick, onMore }: {
  expanded?: boolean;
  emojis: string[];
  mine: Set<string>;
  origin: string;
  onPick: (emoji: string, source: HTMLElement) => void;
  onMore: (e: MouseEvent<HTMLButtonElement>) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const stop = motion.menu(el, {
      opening: true,
      origin,
      items: Array.from(el.querySelectorAll<HTMLElement>('.cxm-quick-btn')),
    });
    return () => stop();
  }, [origin]);
  return (
    <div ref={ref} className="cxm-quick" role="group" aria-label="Реакции"
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const items = [...e.currentTarget.querySelectorAll('button')];
        const at = items.indexOf(e.target as HTMLButtonElement);
        items[(at + (e.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length]?.focus();
      }}>
      {emojis.map((emoji) => (
        <button
          key={emoji}
          type="button"
          className="cxm-quick-btn"
          aria-pressed={mine.has(emoji)}
          aria-label={emoji}
          onPointerDown={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => onPick(emoji, e.currentTarget)}
        >
          <img src={getAppleEmojiUrl(emoji)} alt="" draggable={false} />
        </button>
      ))}
      <button type="button" className="cxm-quick-btn cxm-quick-more" aria-expanded={Boolean(expanded)}
        aria-label={expanded ? 'Назад к действиям' : 'Все эмодзи'} title={expanded ? 'Назад к действиям' : 'Все эмодзи'}
        onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={onMore}>
        <Plus size={18} aria-hidden="true" />
      </button>
    </div>
  );
}
