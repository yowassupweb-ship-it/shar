import { useId } from 'react';
import type { CoreChatUsage, CoreLimit, CoreMessage, CoreThread } from './api';
import { formatTokens, modelLabel } from './parts';

const AGENT_NAME: Record<string, string> = { gemini: 'Gemini', deepseek: 'DeepSeek', claude: 'Claude', codex: 'GPT', kimi: 'Kimi' };
const WINDOW_NAME: Record<string, string> = { five_hour: '5 ч', seven_day: 'неделя', seven_day_opus: 'неделя Opus', seven_day_sonnet: 'неделя Sonnet', month: 'месяц' };

/** Семейство модели по её имени: у Claude недельные окна свои у Opus и Sonnet. */
export function modelFamily(model?: string): string {
  const m = String(model || '').toLowerCase();
  return /opus/.test(m) ? 'opus' : /sonnet/.test(m) ? 'sonnet' : /haiku/.test(m) ? 'haiku' : '';
}

/**
 * Использование — по выбранной модели. Общие окна подписки (5 часов, неделя) видны всегда; окно модели (seven_day_opus,
 * seven_day_sonnet) — только когда выбрана эта модель: сменили Sonnet на Opus — в шапке окно Opus вместо окна Sonnet.
 */
export function limitsForModel(limits: CoreLimit[] | undefined, model?: string): CoreLimit[] {
  const family = modelFamily(model);
  return (limits ?? []).filter((l) => {
    const own = l.type.match(/^seven_day_(.+)$/);
    return !own || own[1] === family;
  });
}

/** Лимиты подписки агента — в шапке чата: кольцо израсходованного окна и процент; когда сбросится — в подсказке. */
export function LimitBadges({ limits, agent, model }: { limits?: CoreLimit[]; agent: string; model?: string }) {
  if (!limits?.length) return null;
  return (
    <span className="ncore-limits" aria-label={`Лимиты подписки ${agent}`}>
      {limits.map((raw) => {
        // Окно уже сбросилось, а свежих данных ещё нет (они приходят с ответом агента или по «Проверить лимиты») — 0%.
        const l = raw.resetsAt && raw.resetsAt * 1000 <= Date.now() ? { ...raw, used: 0, status: '', resetsAt: 0 } : raw;
        const reset = l.resetsAt ? new Date(l.resetsAt * 1000).toLocaleString('ru-RU', { weekday: l.type.startsWith('seven') ? 'short' : undefined, hour: '2-digit', minute: '2-digit' }) : '';
        const tone = /reject|block|exceed/i.test(l.status) || l.used >= 100 ? 'bad' : l.used >= 80 ? 'warn' : undefined;
        const used = Math.min(100, Math.max(0, l.used));
        return (
          <span key={l.type} className="ncore-limit-badge" data-tone={tone} title={`${agent}${model ? ` · ${model}` : ''}: ${WINDOW_NAME[l.type] || l.type} — израсходовано ${l.used}%${reset ? `, сбросится ${reset}` : ''}${l.overage ? ', идёт перерасход' : ''}`}>
            <svg viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
              <circle cx="7" cy="7" r="5.5" pathLength="100" />
              <circle cx="7" cy="7" r="5.5" pathLength="100" strokeDasharray={`${used} 100`} />
            </svg>
            <span className="ncore-limit-name">{WINDOW_NAME[l.type] || l.type}</span> {l.used}%
          </span>
        );
      })}
    </span>
  );
}

const DEEPSEEK_V4_WINDOW = 1_048_576; // https://api-docs.deepseek.com/api/list-models/

export function contextUsage(work?: CoreThread['lastWork'], deepseekModel?: string) {
  const tokens = work?.context_tokens;
  const capacity = work?.context_window || (['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro'].includes(deepseekModel ?? '')
    ? DEEPSEEK_V4_WINDOW : undefined);
  const share = tokens != null && tokens >= 0 && capacity && capacity > 0 ? Math.min(1, tokens / capacity) : null;
  const percent = share === null ? null : `${Math.round(share * 100)}%`;
  return { tokens, capacity, share, percent };
}

/** Контур из barrel-v2, заливка ограничена корпусом и растёт от дна к крышке. */
export function ContextBarrel({ share }: { share: number | null }) {
  const clip = useId();
  const fillHeight = (23 - 4.7) * (share ?? 0);
  return (
    <svg className="ncore-context-barrel" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <defs>
        <clipPath id={clip}>
          <path d="M5.2 4.7V8.1Q4.6 8.6 4.6 9Q4.6 9.5 5.2 9.9V16Q4.6 16.5 4.6 17Q4.6 17.5 5.2 17.9V20Q4.6 20.5 4.6 21Q4.6 23 12 23Q19.4 23 19.4 21Q19.4 20.5 18.8 20V17.9Q19.4 17.5 19.4 17Q19.4 16.5 18.8 16V9.9Q19.4 9.5 19.4 9Q19.4 8.6 18.8 8.1V4.7Q12 8.7 5.2 4.7Z" />
        </clipPath>
      </defs>
      <rect x="4" y={23 - fillHeight} width="16" height={fillHeight} fill="currentColor" opacity=".65" stroke="none" clipPath={`url(#${clip})`} />
      <path d="M5.2 4.7V8.1Q4.6 8.6 4.6 9Q4.6 9.5 5.2 9.9V16Q4.6 16.5 4.6 17Q4.6 17.5 5.2 17.9V20Q4.6 20.5 4.6 21Q4.6 23 12 23Q19.4 23 19.4 21Q19.4 20.5 18.8 20V17.9Q19.4 17.5 19.4 17Q19.4 16.5 18.8 16V9.9Q19.4 9.5 19.4 9Q19.4 8.6 18.8 8.1V4.7" />
      <ellipse cx="12" cy="3.9" rx="7.4" ry="3" />
      <ellipse cx="16" cy="3.8" rx="1.1" ry=".48" fill="currentColor" stroke="none" />
      <path d="M4.6 9Q4.6 11.4 12 11.4T19.4 9M4.6 17Q4.6 19.4 12 19.4T19.4 17" />
    </svg>
  );
}

function seconds(ms: number): string {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)} мин ${s % 60} с` : `${s} с`;
}

/**
 * Статистика чата — по открытым сообщениям: загрузка контекста (сколько агент перечитывает на каждом шаге), токены,
 * доля из кэша, ответы и их время по агентам, лимит подписки и оценка стоимости там, где сервер знает тариф.
 */
export function ChatStats({ id, context, messages, limits, agent, usage }: { id: string; context: ReturnType<typeof contextUsage>; messages: CoreMessage[]; limits?: CoreLimit[]; agent?: string; usage?: CoreChatUsage | null }) {
  const answers = messages.filter((m) => m.role === 'agent' && m.status !== 'queued' && m.status !== 'working');
  const total = { input: 0, cached: 0, output: 0, failed: 0 };
  const byAgent = new Map<string, { runs: number; ms: number; model: string }>();
  for (const m of answers) {
    const w = m.props.work || {};
    total.input += w.input_tokens || 0;
    total.cached += w.cached_input_tokens || 0;
    total.output += (w.output_tokens || 0) + (w.thinking_tokens || 0);
    if (m.status === 'failed' || m.props.failed) total.failed += 1;
    const key = m.props.provider || m.actor;
    const row = byAgent.get(key) || { runs: 0, ms: 0, model: '' };
    row.runs += 1;
    row.ms += w.duration_ms || 0;
    row.model = m.props.model || row.model;
    byAgent.set(key, row);
  }
  const { tokens, capacity, share, percent } = context;
  const heavy = share !== null && share >= 0.6;
  const input = usage?.inputTokens ?? total.input;
  const output = usage?.outputTokens ?? total.output;
  const cache = usage?.cachedTokens ?? total.cached;
  const runs = usage?.runs ?? answers.length;
  const cost = usage?.costUsd ?? 0;

  return (
    <section id={id} className="ncore-stats" aria-label="Статистика чата" tabIndex={0}>
      <header className="ncore-stat-heading">
        <h2>Контекст чата</h2>
        <strong data-heavy={heavy || undefined}>{percent ?? '—'}</strong>
      </header>
      <div className="ncore-stat-hint">{tokens != null
        ? `${tokens.toLocaleString('ru-RU')}${capacity ? ` из ${capacity.toLocaleString('ru-RU')}` : ''} токенов${capacity ? '' : ' · размер окна неизвестен'}`
        : 'Данных пока нет'}</div>
      {share !== null && <div className="ncore-stat-bar" data-heavy={heavy || undefined} aria-hidden="true"><i style={{ width: `${share * 100}%` }} /></div>}
      {heavy && <p className="ncore-stat-hint">Чтобы освободить контекст, используйте /compact или начните новый чат.</p>}
      <dl className="ncore-stat-details">
        <div><dt>Токены за чат</dt><dd>{formatTokens(input + output)}</dd></div>
        <div><dt>Вход / выход</dt><dd>{formatTokens(input)} / {formatTokens(output)}</dd></div>
        <div><dt>Из кэша</dt><dd>{input ? `${Math.round(cache / input * 100)}%` : '—'}</dd></div>
        <div><dt>Ответы</dt><dd>{runs}{total.failed ? ` · ${total.failed} без ответа` : ''}</dd></div>
        {cost > 0 && <div><dt>Оценка стоимости</dt><dd>{cost.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 4 })} $</dd></div>}
      </dl>
      {(byAgent.size > 1 || !!limits?.length) && (
        <details className="ncore-stat-more">
          <summary>{byAgent.size > 1 && limits?.length ? 'Агенты и лимиты' : limits?.length ? 'Лимиты подписки' : 'По агентам'}</summary>
          {byAgent.size > 1 && <div className="ncore-stat-agents">
            {[...byAgent].map(([key, row]) => (
              <span key={key}><b>{AGENT_NAME[key] || key}</b>{row.model ? ` ${modelLabel(row.model)}` : ''} · {row.runs} · {seconds(row.ms / row.runs)}</span>
            ))}
          </div>}
          {!!limits?.length && <LimitBadges limits={limits} agent={agent || 'Claude'} />}
        </details>
      )}
    </section>
  );
}
