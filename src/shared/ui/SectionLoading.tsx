/** Тихое ожидание при первом открытии раздела. Задержка только у подсказки, данные показываем сразу. */
export function LoadingRows({ label, compact = false }: { label: string; compact?: boolean }) {
  return (
    <div className="nx-loading nx-loading-rows" data-compact={compact || undefined} aria-busy="true" role="status" aria-label={label}>
      {[62, 78, 47, 68, 51, 72, 56, 64].map((width) => (
        <div className="nx-skel-row" key={width} aria-hidden="true">
          <span className="nx-skel nx-skel-avatar" />
          <span className="nx-skel-lines">
            <span className="nx-skel nx-skel-line" style={{ width: width + '%' }} />
            {!compact && <span className="nx-skel nx-skel-line" style={{ width: width / 2 + '%' }} />}
          </span>
        </div>
      ))}
    </div>
  );
}

export function SectionLoading({ section }: { section: string }) {
  return (
    <div className="nx-loading-section">
      <LoadingRows label={section === 'core' ? 'Загружаю Ядро' : 'Загружаю раздел'} compact={section !== 'chats' && section !== 'core'} />
    </div>
  );
}
