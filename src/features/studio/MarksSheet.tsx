import { Fragment, useEffect, useRef, useState } from 'react';
import { Eraser, PencilRuler, Save, Trash2, Wand2 } from 'lucide-react';
import { Sheet } from '@/shared/ui/overlay';
import { showToast } from '@/shared/ui/Toast';
import { studioApi, type StudioImage } from './api';
import { useMarkStage } from './useMarkStage';

/**
 * Правки на картинке: точка или область + пояснение. Метки уходят в следующую
 * генерацию текстом и схемой с номерами — агент меняет ровно отмеченное.
 *
 * Картинка слева, список меток справа: видно все пояснения сразу и не надо
 * мотать лист; щёлкнули по метке — сразу правите её текст.
 */
export function MarksSheet({ image, onClose, onSaved, onRefine }: {
  image: StudioImage;
  onClose: () => void;
  onSaved: (image: StudioImage) => void;
  onRefine: (image: StudioImage) => void;
}) {
  const { marks, setMarks, drag, active, setActive, stage, down, move, up, cancelDrag, remove, note } = useMarkStage(image.marks);
  const [busy, setBusy] = useState(false);
  const noteRefs = useRef<Array<HTMLTextAreaElement | null>>([]);

  useEffect(() => {
    if (active !== null) noteRefs.current[active]?.focus();
  }, [active]);

  async function save(refine = false) {
    setBusy(true);
    try {
      const clean = marks.map((m, i) => ({ ...m, n: i + 1, note: m.note.trim() }));
      const got = await studioApi.patchImage(image.id, { marks: clean });
      onSaved(got.image);
      onClose();
      if (refine) onRefine(got.image);
      else showToast(clean.length ? `Сохранено меток: ${clean.length}` : 'Метки убраны', 'success');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не сохранилось', 'error');
      setBusy(false);
    }
  }

  return (
    <Sheet wide title="Правки на картинке" onClose={onClose} busy={busy}
      footer={(<>
        <button type="button" className="nx-ghost" data-tone="danger" disabled={!marks.length || busy} onClick={() => { setMarks([]); setActive(null); }}>
          <Eraser size={15} aria-hidden="true" /> Очистить
        </button>
        <span style={{ flex: 1 }} />
        <button type="button" className="nx-ghost" disabled={busy} onClick={() => void save(false)}><Save size={15} aria-hidden="true" /> Сохранить</button>
        <button type="button" className="nx-primary" disabled={busy} onClick={() => void save(true)}><Wand2 size={15} aria-hidden="true" /> Сохранить и доработать</button>
      </>)}>
      <div className="nst-marks">
        <div className="nst-marks-stage">
          <p className="nst-hint"><PencilRuler size={13} aria-hidden="true" /> Щёлкните точку или обведите область на картинке.</p>
          <div ref={stage} className={`nst-markstage${active !== null ? ' is-editing' : ''}`}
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
        </div>

        <aside className="nst-marks-side">
          {marks.length ? (
            <div className="nst-markrows">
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
          ) : (
            <div className="nst-marks-empty">
              <span className="nst-marks-emptyicon"><PencilRuler size={18} aria-hidden="true" /></span>
              <b>Отметьте, что поправить</b>
              <p>Обведите область или поставьте точку на картинке — справа появится метка с пояснением.</p>
            </div>
          )}
          <p className="nst-marks-tip">Метки уйдут в следующую генерацию: агент изменит только отмеченные места, остальное оставит как есть.</p>
        </aside>
      </div>
    </Sheet>
  );
}
