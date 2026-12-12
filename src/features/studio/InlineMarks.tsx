import { Fragment, useEffect, useRef, useState } from 'react';
import { PencilRuler, Save, Trash2, Wand2, X } from 'lucide-react';
import { showToast } from '@/shared/ui/Toast';
import { type StudioImage, type StudioMark } from './api';
import { useMarkStage } from './useMarkStage';

const markWord = (n: number) => (n === 1 ? 'метка' : n > 1 && n < 5 ? 'метки' : 'меток');

/**
 * Разметка правок прямо в блоке на доске: картинка остаётся на месте, под ней
 * появляются пояснения. Никаких модалок — доска не теряется из виду.
 */
export function InlineMarks({ image, onCancel, onSave }: {
  image: StudioImage;
  onCancel: () => void;
  onSave: (marks: StudioMark[], refine: boolean) => Promise<void>;
}) {
  const { marks, drag, active, setActive, stage, down, move, up, cancelDrag, remove, note } = useMarkStage(image.marks);
  const [busy, setBusy] = useState(false);
  const noteRefs = useRef<Array<HTMLTextAreaElement | null>>([]);

  useEffect(() => {
    if (active !== null) noteRefs.current[active]?.focus();
  }, [active]);

  async function save(refine: boolean) {
    setBusy(true);
    try {
      await onSave(marks.map((m, i) => ({ ...m, n: i + 1, note: m.note.trim() })), refine);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не сохранилось', 'error');
      setBusy(false);
    }
  }

  return (
    <div className="nst-inline-marks">
      <div className="nst-inline-head">
        <PencilRuler size={13} aria-hidden="true" />
        <b>Правки на картинке</b>
        <span>{marks.length ? `${marks.length} ${markWord(marks.length)}` : 'меток нет'}</span>
        <button type="button" className="nx-icon-btn" aria-label="Закрыть правки" onClick={onCancel}><X size={13} /></button>
      </div>

      <div ref={stage} className="nst-markstage nst-markstage-inline" role="group" aria-label="Отметьте правки на картинке"
        onPointerDown={(e) => { if (!busy) down(e); }} onPointerMove={move} onPointerUp={up} onPointerCancel={cancelDrag}>
        <img src={image.url} alt={image.prompt || 'Изображение для правки'} draggable={false} />
        {marks.map((m, i) => (
          <Fragment key={m.n}>
            {m.w && m.h ? <span className="nst-mark-area" style={{ left: `${m.x * 100}%`, top: `${m.y * 100}%`, width: `${m.w * 100}%`, height: `${m.h * 100}%` }} /> : null}
            <button type="button" className="nst-mark" data-active={active === i || undefined}
              style={{ left: `${m.x * 100}%`, top: `${m.y * 100}%` }} title={m.note || `Метка ${m.n}`}
              onPointerDown={(e) => { e.stopPropagation(); setActive(i); }}>
              <b>{m.n}</b>
            </button>
          </Fragment>
        ))}
        {drag && <span className="nst-mark-draft" style={{
          left: `${Math.min(drag.x0, drag.x1) * 100}%`, top: `${Math.min(drag.y0, drag.y1) * 100}%`,
          width: `${Math.abs(drag.x1 - drag.x0) * 100}%`, height: `${Math.abs(drag.y1 - drag.y0) * 100}%`,
        }} />}
      </div>

      <p className="nst-inline-hint">Щёлкните точку или обведите область — появится метка с пояснением.</p>

      {marks.length > 0 && (
        <div className="nst-markrows nst-markrows-inline">
          {marks.map((m, i) => (
            <div key={m.n} className="nst-markrow" data-active={active === i || undefined} onClick={() => setActive(i)}>
              <span className="nst-marknum">{m.n}</span>
              <textarea ref={(el) => { noteRefs.current[i] = el; }} rows={2} value={m.note} maxLength={300}
                placeholder="Что изменить в этом месте" aria-label={`Пояснение к метке ${m.n}`}
                onChange={(e) => note(i, e.target.value)} />
              <button type="button" className="nx-icon-btn" aria-label={`Удалить метку ${m.n}`} onClick={(e) => { e.stopPropagation(); remove(i); }}><Trash2 size={13} /></button>
            </div>
          ))}
        </div>
      )}

      <div className="nst-inline-actions">
        <button type="button" className="nx-ghost" onClick={onCancel}>Отмена</button>
        <span className="nst-inline-space" />
        <button type="button" className="nx-ghost" disabled={busy} onClick={() => void save(false)}><Save size={13} aria-hidden="true" /> Сохранить</button>
        <button type="button" className="nx-primary" disabled={busy} onClick={() => void save(true)}><Wand2 size={13} aria-hidden="true" /> Сохранить и доработать</button>
      </div>
    </div>
  );
}
