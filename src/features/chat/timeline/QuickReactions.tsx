import { useEffect, useRef, type MouseEvent } from 'react';
import { Plus } from 'lucide-react';
import { getAppleEmojiUrl } from '@/shared/emoji/appleEmoji';
import { motion } from '../motion/chatMotion';

/**
 * Ряд быстрых реакций в меню сообщения. Появление — той же «каплей», что в демо:
 * панель раскрывается из края, значки всплывают по очереди.
 */
export function QuickReactions({ emojis, mine, origin, onPick, onMore }: {
  emojis: string[];
  mine: Set<string>;
  origin: string;
  onPick: (emoji: string, source: HTMLElement) => void;
  onMore: (e: MouseEvent<HTMLButtonElement>) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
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
    <div ref={ref} className="cxm-quick" role="group" aria-label="Реакции">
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
      <button type="button" className="cxm-quick-btn cxm-quick-more" aria-label="Все эмодзи" title="Все эмодзи"
        onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={onMore}>
        <Plus size={18} aria-hidden="true" />
      </button>
    </div>
  );
}
