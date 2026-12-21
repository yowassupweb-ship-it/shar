import { AlertCircle, Check, Upload, X } from 'lucide-react';
import { myId } from './api';
import { dismissTransfers, pending, useTransfers } from './uploads';

export function TransferStatus() {
  const items = useTransfers((s) => s.user === myId() ? s.items : null);
  if (!items?.length) return null;
  const active = items.find((t) => t.state === 'sending') || items.find(pending);
  const failed = items.filter((t) => t.state === 'error');
  const done = items.filter((t) => t.state === 'done').length;
  const file = active || failed[0] || items[0];
  const saving = active?.state === 'saving';
  const single = items.length === 1;
  const title = active
    ? saving ? 'Сохраняю в папке…' : single ? 'Загрузка файла' : `Загружено ${done} из ${items.length}`
    : failed.length ? single ? 'Не удалось загрузить' : `Не загружено ${failed.length} из ${items.length}`
    : single ? 'Файл загружен' : `Загружено ${done} из ${items.length}`;
  const detail = !active && !failed.length && !single
    ? [...new Set(items.map((t) => t.folder))].join(', ')
    : `${file.name} · ${file.folder}`;
  const Icon = active ? Upload : failed.length ? AlertCircle : Check;
  const bytes = items.reduce((sum, t) => sum + t.size, 0);
  const pct = Math.floor(items.reduce((sum, t) => sum + t.size * t.pct, 0) / bytes);
  return (
    <div className="nf-transfer" data-state={active ? 'busy' : failed.length ? 'error' : 'done'}>
      <Icon size={18} aria-hidden="true" />
      <div className="nf-transfer-copy">
        <div className="nf-transfer-title">
          <span role="status">{title}</span>
          {active && !saving && <span aria-hidden="true">{pct}%</span>}
        </div>
        <div className="nf-transfer-detail" title={failed.length ? failed.map((f) => f.name).join('\n') : detail}>{detail}</div>
        {active && (
          <span className="nf-progress" role="progressbar" aria-label="Передано" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
            <i style={{ transform: `scaleX(${pct / 100})` }} />
          </span>
        )}
      </div>
      {!active && <button type="button" className="nx-icon-btn" onClick={dismissTransfers} aria-label="Скрыть результат загрузки"><X size={15} aria-hidden="true" /></button>}
    </div>
  );
}
