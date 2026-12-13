import { useState } from 'react';
import { PhoneCall } from 'lucide-react';
import { Sheet } from '@/shared/ui/overlay';
import { navigate } from '@/shared/navigation/navigate';
import { showToast } from '@/shared/ui/Toast';
import { meetingApi, meetingLink, MeetingError } from '@/features/calls/meetingApi';
import './NewMeetingSheet.css';

/**
 * «Новый звонок» из меню «плюс». Создаёт комнату-встречу и сразу открывает её:
 * дальше ссылка копируется из шапки звонка и уходит коллегам или наружу.
 */
export default function NewMeetingSheet({ onClose }: { onClose: () => void }) {
  const [title, setTitle] = useState('Встреча');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const meeting = await meetingApi.create(title.trim() || 'Встреча');
      const link = meetingLink(meeting.token);
      // Копируем сразу: чаще всего человек создаёт звонок именно чтобы позвать.
      const copied = navigator.clipboard?.writeText(link);
      if (copied) {
        void copied.then(
          () => showToast('Ссылка на звонок скопирована', 'info'),
          () => undefined,
        );
      }
      onClose();
      navigate(`/call/${encodeURIComponent(meeting.token)}`);
    } catch (err) {
      setError(err instanceof MeetingError ? err.message : 'Не удалось создать звонок');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      title="Новый звонок"
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className="nx-ghost" onClick={onClose}>Отмена</button>
          <button type="button" className="nx-primary" disabled={busy} onClick={() => void submit()}>
            {busy ? 'Создаю' : 'Создать звонок'}
          </button>
        </>
      )}
    >
      <div className="nmc-sheet">
        <div className="nmc-icon" aria-hidden="true"><PhoneCall size={26} /></div>
        <label className="nx-field">
          <span className="nx-sr">Название звонка</span>
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="Название встречи"
            maxLength={120}
            autoFocus
            onKeyDown={(event) => { if (event.key === 'Enter') void submit(); }}
          />
        </label>
        <p className="nx-note">
          Получится ссылка вида <b>/call/…</b>. Её можно отправить коллегам или людям снаружи:
          аккаунт в Шаре для входа не нужен. Звонок идёт до 12 часов, в комнате до 8 человек.
        </p>
        {error && <p className="nx-error" role="alert">{error}</p>}
      </div>
    </Sheet>
  );
}
