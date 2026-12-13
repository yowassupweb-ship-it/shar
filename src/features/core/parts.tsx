import { memo, useEffect, useState, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import remend from 'remend';
import { AlertTriangle, ArrowUpRight, Brain, Check, ChevronRight, Copy, FileText, Globe, Pencil, Search, Table2, Wrench } from 'lucide-react';
import { plural } from '@/shared/ui/format';
import { links } from '@/shared/navigation/routes';
import type { CoreStep, CoreWork } from './api';
import './chain.css';

export const EFFORT_LABEL: Record<string, string> = { low: 'быстро', medium: 'обычно', high: 'тщательно' };

export { modelLabel } from './modelLabel';

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace('.', ',')} млн`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1).replace('.', ',')} тыс.`;
  return String(n);
}

export function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} МБ`;
  if (n >= 1024) return `${Math.round(n / 1024)} КБ`;
  return `${n} Б`;
}

/** «вход 41 тыс. · кэш 34 тыс. · выход 2,4 тыс. · 12 с» — сколько стоила работа, без денег (подписка). */
export function workParts(work?: CoreWork): string[] {
  if (!work) return [];
  const parts: string[] = [];
  const add = (value: number | undefined, label: string) => { if (value) parts.push(`${label} ${formatTokens(value)}`); };
  add(work.input_tokens, 'вход');
  add(work.cached_input_tokens, 'кэш');
  add(work.output_tokens, 'выход');
  add(work.thinking_tokens, 'размышление');
  const seconds = Math.round((work.duration_ms || 0) / 1000);
  if (seconds) parts.push(seconds >= 60 ? `${Math.floor(seconds / 60)} мин ${seconds % 60} с` : `${seconds} с`);
  return parts;
}

// ── Markdown ответа ─────────────────────────────────────────────────────────

function CodeBlock({ children }: { children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const text = String((children as { props?: { children?: unknown } })?.props?.children ?? '').replace(/\n$/, '');
  return (
    <div className="ncore-code">
      <button type="button" className="ncore-code-copy" onClick={() => { void navigator.clipboard?.writeText(text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1400); }); }}
        aria-label="Скопировать код" title="Скопировать">
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
      <pre>{children}</pre>
    </div>
  );
}

/** Голый внутренний адрес Шара в тексте агента (/tasks?task=…) — ссылкой «открыть»: агенты иногда пишут его без Markdown. */
const BARE_PATH = /(^|[\s«"])(\/(?:office|tasks|calendar|files|contacts|settings)(?:\?[^\s)»"]*[^\s).,;:»"])?)(?=$|[\s).,;:»"])/gm;
/** Голый внешний адрес без протокола: `vs-travel.ru` агент пишет как обычный текст. */
const BARE_DOMAIN = /(^|[\s(«"])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:ru|com|org|net|io|ai|dev|app|co|me|info|biz|pro|su|by|kz|ua|de|fr|it|es|nl|pl|tr|uk|us|ca|au|br|in|jp|cn|рф)(?:\/[^\s)»"]*)?)/giu;
const linkify = (text: string) => text
  .replace(BARE_PATH, (_m, lead: string, path: string) => `${lead}[открыть](${path})`)
  .replace(BARE_DOMAIN, (all, lead: string, url: string, offset: number) => {
    // Уже ссылка Markdown или протокол перед адресом — не трогаем.
    const before = text.slice(Math.max(0, offset - 2), offset + lead.length);
    if (/(?:https?:\/\/|\]\(|mailto:)$/i.test(before)) return all;
    return `${lead}[${url}](https://${url})`;
  });
const MD_PLUGINS = [remarkGfm, remarkBreaks];
const MD_COMPONENTS: Components = {
  a: ({ href, children }) => (href?.startsWith('/')
    ? <a href={href} className="ncore-inlink">{children}</a>
    : <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>),
  img: ({ src, alt, title }) => src ? <img src={src} alt={alt} title={title} /> : null,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  table: ({ children }) => <div className="ncore-table"><table>{children}</table></div>,
};

/** Ответ агента: Markdown с таблицами и кодом. Внешние ссылки — в новом окне, внутренние (/office…, /tasks…) — в Шаре;
 *  таблица широкая — прокручивается сама. */
export const MarkdownText = memo(function MarkdownText({ text, streaming = false }: { text: string; streaming?: boolean }) {
  // Временно закрываем разметку по мере прихода текста, не меняя оригинал ответа.
  const markdown = streaming ? remend(text, { linkMode: 'text-only', katex: false }) : text;
  return (
    <div className="ncore-md">
      <Markdown remarkPlugins={MD_PLUGINS} components={MD_COMPONENTS}>{linkify(markdown)}</Markdown>
    </div>
  );
});

// ── Цепочка шагов ───────────────────────────────────────────────────────────

/** Сколько шагов видно без разворота: последние — это и есть «что происходит сейчас». */
const VISIBLE_STEPS = 4;

const STEP_ICON: Array<[RegExp, typeof Search]> = [
  [/search|find|grep|glob/i, Search],
  [/table|sheet|cell/i, Table2],
  [/write|edit|update|create|patch/i, Pencil],
  [/web|fetch|http|browser/i, Globe],
  [/read|doc|note|item|file/i, FileText],
];
const iconFor = (name = '') => STEP_ICON.find(([re]) => re.test(name))?.[1] ?? Wrench;

/** Из результата шага берём проверенный id объекта, чтобы сразу открыть то, что агент читает или меняет. */
function stepTarget(step: CoreStep): string | null {
  if (step.kind !== 'tool' || step.is_error) return null;
  const name = (step.name || '').replace(/^mcp__shar__/, '').replace(/^shar__/, '');
  const task = /^task_(read|edit|update|create)$/.test(name);
  const document = /^(edit|update|create)_document$/.test(name);
  const note = /^(edit|update|create)_note$/.test(name);
  if (!task && !document && !note && name !== 'read_item') return null;
  const parse = (value?: string): Record<string, unknown> => {
    try { const data = JSON.parse(value || '{}'); return data && typeof data === 'object' && !Array.isArray(data) ? data : {}; }
    catch { return {}; }
  };
  const input = parse(step.input);
  const output = name === 'read_item' || name.startsWith('create_') || name === 'task_create' ? parse(step.output) : {};
  const created = output.created && typeof output.created === 'object' ? output.created as Record<string, unknown> : {};
  const id = String(input.id || output.id || created.id || '');
  if (!id) return null;
  if (task) return links.task(id);
  if (name === 'read_item') {
    const kind = String(output.kind || '');
    return ['note', 'document'].includes(kind) ? links.office(kind, id) : null;
  }
  if (document) return links.office('document', id);
  if (note) return links.office('note', id);
  return null;
}

/** Что агент делал: шаги с аргументами и результатом. Пока работает — развёрнуто (видно, что происходит); готово —
 *  одна строка «Сделано: N шагов · время», раскрывается по щелчку. Длинную цепочку сворачиваем до последних шагов. */
export function Chain({ steps, live, durationMs, body, headless }: { steps: CoreStep[]; live?: boolean; durationMs?: number; body?: string; headless?: boolean }) {
  const [full, setFull] = useState(false);
  const [open, setOpen] = useState(Boolean(live));
  useEffect(() => { setOpen(Boolean(live)); }, [live]);
  // Некоторые CLI присылают финальный ответ ещё и как шаг. В ленте он не нужен второй раз.
  const visible = steps.filter((step) => {
    if (step.kind !== 'text' || !body) return true;
    const note = (step.text || '').trim().replace(/…$/, '');
    return !note || !body.trim().startsWith(note);
  });
  const seconds = Math.round((durationMs || 0) / 1000);
  const hidden = headless || full ? 0 : Math.max(0, visible.length - VISIBLE_STEPS);
  const shown = hidden ? visible.slice(hidden) : visible;
  const tools = visible.filter((s) => s.kind === 'tool').length;
  // Сервер не пустил без разрешения человека — это не сбой, а остановка «спросить»: считаем отдельно.
  const gated = (s: CoreStep) => Boolean(s.is_error && s.output?.startsWith('Нужно разрешение'));
  const errors = visible.filter((s) => s.is_error && !gated(s)).length;
  if (!visible.length) return null;
  return (
    <div className="ncore-chain" data-live={live || undefined} data-open={open || undefined} data-headless={headless || undefined}>
      {!headless && (
        <button type="button" className="ncore-chain-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          <ChevronRight size={13} className="ncore-chain-chevron" aria-hidden="true" />
          <strong>{live ? 'Работает' : 'Ход работы'}{tools ? ` · ${tools} ${plural(tools, ['шаг', 'шага', 'шагов'])}` : ''}</strong>
          <span className="ncore-chain-count">
            {errors ? `${errors} ${plural(errors, ['ошибка', 'ошибки', 'ошибок'])}` : ''}{errors && seconds ? ' · ' : ''}{!live && seconds ? (seconds >= 60 ? `${Math.floor(seconds / 60)} мин ${seconds % 60} с` : `${seconds} с`) : ''}
          </span>
        </button>
      )}
      {(open || headless) && (
        <>
          {!headless && hidden > 0 && (
            <button type="button" className="ncore-chain-more" onClick={() => setFull(true)}>
              ещё {hidden} {plural(hidden, ['шаг', 'шага', 'шагов'])} выше
            </button>
          )}
          <ol className="ncore-chain-list">
            {shown.map((step, index) => {
              if (step.kind === 'text') {
                const note = (step.text || '').trim();
                return <li key={hidden + index} className="ncore-chain-say">
                  <details><summary><span className="ncore-chain-node"><Brain size={11} aria-hidden="true" /></span><span>Обдумал задачу</span></summary>
                    <p>{note}</p>
                  </details>
                </li>;
              }
              const Icon = iconFor(step.name);
              const target = stepTarget(step);
              const running = Boolean(live && hidden + index === visible.length - 1 && !step.ms && !step.output && !step.is_error);
              return (
                <li key={hidden + index} data-error={(step.is_error && !gated(step)) || undefined} data-running={running || undefined}>
                  <details className="ncore-chain-step">
                    <summary title={step.name}>
                      <span className="ncore-chain-node"><Icon size={12} className="ncore-chain-icon" aria-hidden="true" /></span>
                      <b>{step.hint || step.name}</b>
                      {target && <a className="ncore-chain-target" href={target} onClick={(e) => e.stopPropagation()} aria-label="Открыть материал или задачу" title="Открыть в Шаре"><ArrowUpRight size={13} aria-hidden="true" /></a>}
                      {step.is_error && !gated(step) && <em className="ncore-chain-err"><AlertTriangle size={11} aria-hidden="true" /> ошибка</em>}
                      {gated(step) && <em className="ncore-chain-gate">нужно разрешение</em>}
                      {running && <em className="ncore-chain-running">выполняется<span className="ncore-chain-dots" aria-hidden="true">•••</span></em>}
                      {step.ms ? <time>{step.ms >= 1000 ? `${Math.round(step.ms / 1000)} с` : `${step.ms} мс`}</time> : null}
                    </summary>
                    {step.input && <pre className="ncore-chain-io" data-label="Вход">{step.input}</pre>}
                    {step.output && <pre className="ncore-chain-io" data-label="Результат">{step.output}</pre>}
                  </details>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </div>
  );
}
