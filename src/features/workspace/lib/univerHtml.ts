/**
 * Документ Univer (снимок) → HTML без потерь того, что люди реально делают в документах: абзацы и заголовки,
 * списки (маркированные, нумерованные, чек-листы, вложенность), выравнивание, жирный, курсив, подчёркнутый,
 * зачёркнутый, цвет и фон текста, кегль, верхний/нижний индекс, ссылки, картинки, таблицы, разрывы страниц.
 *
 * Зачем: 1) «Копировать весь документ» — в буфер уходит текст из модели, а не то, что успел разложить холст;
 * 2) переезд документов на новый редактор (TipTap/ProseMirror понимает этот HTML напрямую).
 *
 * Поток Univer (body.dataStream) — текст со служебными символами: «\r» — конец абзаца, «\n» — конец раздела,
 * «\x1A…\x0F» — таблица (строки «\x1B…\x0E», ячейки «\x1C…\x1D»), «\x1F…\x1E» — границы ссылки и прочих
 * диапазонов, «\b» — встроенный объект (картинка), «\f» — разрыв страницы. Оформление символов — в textRuns
 * (полуинтервалы [st, ed)), абзаца — в paragraphs (startIndex указывает на его «\r»).
 */

interface Ts {
  bl?: number; it?: number; fs?: number; ff?: string; va?: number;
  ul?: { s?: number }; st?: { s?: number };
  cl?: { rgb?: string | null }; bg?: { rgb?: string | null };
}
interface Run { st: number; ed: number; ts?: Ts }
interface Para {
  startIndex: number;
  paragraphId?: string;
  paragraphStyle?: { namedStyleType?: number; horizontalAlign?: number; headingId?: string } & Record<string, unknown>;
  bullet?: { listId: string; listType?: string; nestingLevel?: number; startNumber?: number };
}
interface Range { startIndex: number; endIndex: number; rangeType: number; rangeId?: string; properties?: { url?: string; fieldType?: string; cachedResult?: string; breakType?: string } }
interface Block { startIndex: number; blockId: string }
interface Snapshot {
  body?: { dataStream?: string; textRuns?: Run[]; paragraphs?: Para[]; customRanges?: Range[]; customBlocks?: Block[]; tables?: Array<{ startIndex: number; tableId: string }>; sectionBreaks?: Array<{ startIndex: number }> };
  /** Свойства таблиц по id: строки (высота, ячейки — объединение, заливка, ширина), столбцы (ширина), поля ячеек. */
  tableSource?: Record<string, TableSource>;
  lists?: Record<string, { listType?: string; nestingLevel?: Array<{ glyphType?: number; glyphFormat?: string }> }>;
  drawings?: Record<string, { source?: unknown; title?: string; description?: string; transform?: { width?: number; height?: number } }>;
}

type TableSource = Record<string, unknown> & {
  tableRows?: Array<Record<string, unknown> & { tableCells?: Array<Record<string, unknown>> }>;
  tableColumns?: Array<{ size?: { width?: { v?: number } } }>;
};

const NAMED_TAG: Record<number, string> = { 2: 'h1', 3: 'h2', 4: 'h1', 5: 'h2', 6: 'h3', 7: 'h4', 8: 'h5' };
const ALIGN: Record<number, string> = { 2: 'center', 3: 'right', 4: 'justify', 5: 'justify', 6: 'justify' };
const HYPERLINK = 0;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const safeUrl = (u: string) => (/^(https?:|mailto:|tel:|\/|#)/i.test(u.trim()) ? u.trim() : '');
const color = (c?: string | null) => (c && /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\))$/i.test(c.trim()) ? c.trim() : '');

export function tableCellCss(src: Record<string, unknown> | undefined): string {
  if (!src) return '';
  const css: string[] = [];
  const margin = src.margin as Record<string, { v?: number }> | undefined;
  for (const [key, side] of [['start', 'left'], ['end', 'right'], ['top', 'top'], ['bottom', 'bottom']]) {
    const value = margin?.[key]?.v;
    if (Number.isFinite(value)) css.push(`padding-${side}:${value}px`);
    const border = src['border' + side[0].toUpperCase() + side.slice(1)] as { width?: { v?: number }; dashStyle?: number; color?: { rgb?: string } } | undefined;
    const width = border?.width?.v;
    if (width === 0) css.push(`border-${side}:none`);
    else if (Number.isFinite(width)) css.push(`border-${side}:${width}px ${border?.dashStyle === 2 ? 'dotted' : border?.dashStyle === 3 ? 'dashed' : 'solid'} ${color(border?.color?.rgb) || 'currentColor'}`);
  }
  const vertical = { 2: 'top', 3: 'middle', 4: 'bottom' }[Number(src.vAlign) as 2 | 3 | 4];
  if (vertical) css.push(`vertical-align:${vertical}`);
  return css.join(';');
}

function listKind(snapshot: Snapshot, b: NonNullable<Para['bullet']>): 'ul' | 'ol' | 'task' {
  const type = String(b.listType || snapshot.lists?.[b.listId]?.listType || b.listId || '').toUpperCase();
  if (type.includes('CHECK')) return 'task';
  return type.includes('ORDER') ? 'ol' : 'ul';
}

function inlineHtml(text: string, ts: Ts | undefined, editor: boolean): string {
  let html = esc(text).replace(/\v/g, '<br>');
  if (!editor) html = html.replace(/\t/g, '&emsp;');
  if (!ts) return html;
  const css: string[] = [];
  const cl = color(ts.cl?.rgb);
  const bg = color(ts.bg?.rgb);
  if (cl) css.push(`color:${cl}`);
  if (bg) css.push(`background-color:${bg}`);
  // Кавычки в списке шрифтов — одинарные: двойные закрыли бы атрибут style.
  if (ts.ff) css.push(`font-family:${esc(ts.ff.replace(/;/g, '').replace(/"/g, "'"))}`);
  if (ts.fs) css.push(`font-size:${Math.round(ts.fs * 100) / 100}pt`);
  if (css.length) html = `<span style="${css.join(';')}">${html}</span>`;
  if (ts.va === 2) html = `<sub>${html}</sub>`;
  if (ts.va === 3) html = `<sup>${html}</sup>`;
  if (ts.st?.s) html = `<s>${html}</s>`;
  if (ts.ul?.s) html = `<u>${html}</u>`;
  if (ts.it) html = `<em>${html}</em>`;
  if (ts.bl) html = `<strong>${html}</strong>`;
  return html;
}

export interface UniverHtmlOptions {
  /** Картинка: адрес из рисунка; null — пропустить. По умолчанию — source рисунка как есть. */
  image?: (source: string) => string | null;
  /** Для нового редактора: стиль абзаца целиком (data-ps) и id картинки (data-block-id) — чтобы сохранить без потерь. */
  editor?: boolean;
}

export function univerToHtml(snapshot: Snapshot, options: UniverHtmlOptions = {}): string {
  return convert(snapshot, options);
}

function convert(snapshot: Snapshot, options: UniverHtmlOptions): string {
  const body = snapshot.body;
  const stream = String(body?.dataStream || '');
  if (!stream) return '';
  const paraAt = new Map((body?.paragraphs || []).map((p) => [p.startIndex, p]));
  const sectionAt = new Map((body?.sectionBreaks || []).map((section) => [section.startIndex, section]));
  const links = (body?.customRanges || []).filter((r) => r.rangeType === HYPERLINK && r.properties?.url);
  const fields = new Map((body?.customRanges || []).filter((r) => r.rangeType === 1 && ['PAGE', 'NUMPAGES'].includes(r.properties?.fieldType || '')).map((field) => [field.startIndex, field]));
  const columnBreaks = new Set((body?.customRanges || []).filter((r) => r.properties?.breakType === 'column').map((r) => r.startIndex));
  const linkUrls: Array<string | undefined> = [];
  for (const link of links) {
    const url = safeUrl(link.properties!.url!);
    if (url) for (let i = Math.max(0, link.startIndex); i <= Math.min(link.endIndex, stream.length - 1); i += 1) linkUrls[i] ??= url;
  }
  const blockAt = new Map((body?.customBlocks || []).map((b) => [b.startIndex, b.blockId]));
  const imageOf = options.image ?? ((source: string) => source);

  // Оформление каждого символа. Фрагменты могут перекрываться — как и в Univer (engine-render getTextRun), побеждает
  // тот, что стоит в списке позже.
  const styles = new Array<Ts | undefined>(stream.length);
  for (const run of body?.textRuns || []) for (let i = Math.max(0, run.st); i < Math.min(run.ed, stream.length); i += 1) styles[i] = run.ts;
  const styleAt = (i: number): Ts | undefined => styles[i];

  // Строим абзацы и таблицы; списки сворачиваем после.
  type Item = { kind: 'para'; tag: string; align: string; html: string; ps?: string; bullet?: ListItem }
    | { kind: 'raw'; html: string };
  const out: Item[] = [];
  // Стек таблиц: каждая — строки → ячейки → HTML абзацев внутри.
  type Cell = { html: string; src?: Record<string, unknown> };
  const tables: Array<{ rows: Cell[][]; cell: Item[] | null; source?: TableSource }> = [];
  const tableAt = new Map((body?.tables || []).map((t) => [t.startIndex, t.tableId]));
  let inline = '';
  let pending = '';
  let pendingTs: Ts | undefined;
  let pendingLink: string | undefined;

  const flushText = () => {
    if (!pending) return;
    let html = inlineHtml(pending, pendingTs, Boolean(options.editor));
    if (pendingLink) html = `<a href="${esc(pendingLink)}">${html}</a>`;
    inline += html;
    pending = '';
  };
  const sink = (): Item[] => tables[tables.length - 1]?.cell ?? out;
  const endParagraph = (index: number) => {
    flushText();
    const p = paraAt.get(index);
    const outline = Number(p?.paragraphStyle?.outlineLevel);
    const tag = NAMED_TAG[p?.paragraphStyle?.namedStyleType ?? 0] ?? (outline >= 0 && outline < 6 ? `h${outline + 1}` : 'p');
    const align = ALIGN[p?.paragraphStyle?.horizontalAlign ?? 0] ?? '';
    const bullet = p?.bullet ? {
      id: p.bullet.listId, start: p.bullet.startNumber, kind: listKind(snapshot, p.bullet), level: Math.max(0, Math.min(8, p.bullet.nestingLevel ?? 0)),
      checked: String(p.bullet.listType || '').toUpperCase() === 'CHECK_LIST_CHECKED',
      format: snapshot.lists?.[p.bullet.listId]?.nestingLevel?.[p.bullet.nestingLevel ?? 0],
    } : undefined;
    const section = index >= 0 && index + 1 < stream.length - 1 ? sectionAt.get(index + 1) : undefined;
    const ps = options.editor && p ? esc(JSON.stringify({ ...(p.paragraphStyle || {}), __id: p.paragraphId, __section: section })) : undefined;
    sink().push({ kind: 'para', tag: bullet ? 'p' : tag, align, html: inline, bullet, ps });
    inline = '';
  };

  for (let i = 0; i < stream.length; i += 1) {
    const field = fields.get(i);
    if (options.editor && field && field.endIndex >= i && field.endIndex < stream.length) {
      flushText();
      const cached = field.properties?.cachedResult || stream.slice(i + 1, field.endIndex) || '1';
      inline += `<span data-word-field="${esc(JSON.stringify(field))}">${esc(cached)}</span>`;
      i = field.endIndex;
      continue;
    }
    const ch = stream[i];
    if (ch === '\v' && columnBreaks.has(i)) {
      flushText();
      inline += '<br data-break-type="column">';
      continue;
    }
    switch (ch) {
      case '\r': endParagraph(i); continue;
      case '\n': case '\0': flushText(); continue;
      case '\x1F': case '\x1E': case '\x10': case '\x11': case '\x12': case '\x13': case '\x14': case '\x15': flushText(); continue;
      case '\f': flushText(); if (inline) endParagraph(-1); sink().push({ kind: 'raw', html: '<hr data-page-break="true">' }); continue;
      case '\b': {
        flushText();
        const id = blockAt.get(i);
        const drawing = id ? snapshot.drawings?.[id] : undefined;
        const src = typeof drawing?.source === 'string' ? imageOf(drawing.source) : null;
        if (src) {
          const w = drawing?.transform?.width;
          const h = drawing?.transform?.height;
          inline += `<img src="${esc(src)}" alt="${esc(String(drawing?.description || drawing?.title || ''))}"${w ? ` width="${Math.round(w)}"` : ''}${h ? ` height="${Math.round(h)}"` : ''}${options.editor ? ` data-block-id="${esc(id!)}"` : ''}>`;
        }
        continue;
      }
      case '\x1A': { flushText(); const id = tableAt.get(i); tables.push({ rows: [], cell: null, source: id ? snapshot.tableSource?.[id] : undefined }); continue; }
      case '\x1B': tables[tables.length - 1]?.rows.push([]); continue;
      case '\x1C': { const t = tables[tables.length - 1]; if (t) t.cell = []; continue; }
      case '\x1D': {
        const t = tables[tables.length - 1];
        if (t?.cell) {
          flushText(); if (inline) endParagraph(-1);
          const r = t.rows.length - 1;
          const row = t.rows[r];
          // Ячейки и строки в tableSource идут в том же порядке, что и в потоке (так требует формат Univer).
          row?.push({ html: renderBlocks(t.cell), src: t.source?.tableRows?.[r]?.tableCells?.[row.length] });
          t.cell = null;
        }
        continue;
      }
      case '\x0E': continue;
      case '\x0F': {
        const t = tables.pop();
        if (t) sink().push({ kind: 'raw', html: tableHtml(t.rows, t.source, Boolean(options.editor)) });
        continue;
      }
      default: {
        const ts = styleAt(i);
        const url = linkUrls[i];
        if (ts !== pendingTs || url !== pendingLink) { flushText(); pendingTs = ts; pendingLink = url; }
        pending += ch;
      }
    }
  }
  flushText();
  if (inline) endParagraph(-1);
  return renderBlocks(out);
}

/**
 * Таблица → HTML. Объединение ячеек — colspan/rowspan, заливка — фон ячейки, ширина столбцов — colwidth (для редактора)
 * или <col>. Для редактора свойства таблицы, строк и ячеек едут целиком в data-атрибутах и возвращаются в снимок
 * как были (lib/pmToUniver.ts): то, чего редактор не показывает (границы, поля, высота строк), не теряется.
 */
function tableHtml(rows: Array<Array<{ html: string; src?: Record<string, unknown> }>>, source: TableSource | undefined, editor: boolean): string {
  const widths = (source?.tableColumns || []).map((c) => Math.round(Number(c?.size?.width?.v) || 0));
  const props = <T extends Record<string, unknown>>(o: T | undefined, drop: string): Record<string, unknown> | null => {
    if (!o) return null;
    const rest: Record<string, unknown> = { ...o };
    delete rest[drop];
    return rest;
  };
  const tableProps = props(source, 'tableRows');
  if (tableProps) delete tableProps.tableColumns;
  const occupied: number[] = [];
  const body = rows.map((cells, r) => {
    const rowProps = props(source?.tableRows?.[r], 'tableCells');
    let col = 0;
    const tds = cells.map((cell) => {
      while ((occupied[col] || 0) > r) col += 1;
      const src = cell.src || {};
      const span = Math.max(1, Number(src.columnSpan) || 1);
      const rspan = Math.max(1, Number(src.rowSpan) || 1);
      const w = widths.slice(col, col + span);
      for (let k = 0; k < span; k += 1) occupied[col + k] = r + rspan;
      col += span;
      const bg = color((src.backgroundColor as { rgb?: string } | undefined)?.rgb);
      const style = [bg ? `background-color:${bg}` : '', tableCellCss(src)].filter(Boolean).join(';');
      const attrs = [
        span > 1 ? ` colspan="${span}"` : '',
        rspan > 1 ? ` rowspan="${rspan}"` : '',
        editor && w.length === span && w.every((x) => x > 0) ? ` data-colwidth="${w.join(',')}"` : '',
        style ? ` style="${esc(style)}"` : '',
        editor && cell.src ? ` data-cell="${esc(JSON.stringify(cell.src))}"` : '',
      ].join('');
      return `<td${attrs}>${cell.html || '<p></p>'}</td>`;
    }).join('');
    return `<tr${editor && rowProps ? ` data-row="${esc(JSON.stringify(rowProps))}"` : ''}>${tds}</tr>`;
  }).join('');
  const cols = !editor && widths.length && widths.every((x) => x > 0) ? `<colgroup>${widths.map((x) => `<col style="width:${x}px">`).join('')}</colgroup>` : '';
  return `<table${editor && tableProps ? ` data-table="${esc(JSON.stringify(tableProps))}"` : ''}>${cols}<tbody>${body}</tbody></table>`;
}

interface ListItem { kind: 'ul' | 'ol' | 'task'; level: number; id?: string; start?: number; checked?: boolean; format?: { glyphType?: number; glyphFormat?: string } }

/** Абзацы → HTML, подряд идущие пункты списка — в ul/ol с вложенностью по nestingLevel. */
function renderBlocks(items: Array<{ kind: 'para'; tag: string; align: string; html: string; ps?: string; bullet?: ListItem } | { kind: 'raw'; html: string }>): string {
  let html = '';
  const open: Array<{ kind: 'ul' | 'ol' | 'task'; level: number; id?: string }> = [];
  const counters = new Map<string, number>();
  const closeTo = (level: number) => {
    while (open.length && open[open.length - 1].level > level) html += `</li></${tagOf(open.pop()!.kind)}>`;
  };
  const tagOf = (k: 'ul' | 'ol' | 'task') => (k === 'ol' ? 'ol' : 'ul');
  const openTag = (k: 'ul' | 'ol' | 'task') => (k === 'task' ? '<ul data-type="taskList">' : `<${tagOf(k)}>`);
  const liTag = (k: 'ul' | 'ol' | 'task', checked?: boolean) => (k === 'task' ? `<li data-type="taskItem" data-checked="${checked ? 'true' : 'false'}">` : '<li>');
  const attrs = (item: { align: string; ps?: string }) => `${item.align ? ` style="text-align:${item.align}"` : ''}${item.ps ? ` data-ps="${item.ps}"` : ''}`;
  for (const item of items) {
    if (item.kind === 'para' && item.bullet) {
      const { kind, level, id, start, format } = item.bullet;
      const key = `${id}:${level}`;
      const number = start ?? counters.get(key);
      if (kind === 'ol') counters.set(key, (number ?? 1) + 1);
      closeTo(level);
      const top = open[open.length - 1];
      if (top && top.level === level && (top.kind !== kind || top.id !== id || start !== undefined)) { html += `</li></${tagOf(open.pop()!.kind)}>`; }
      const cur = open[open.length - 1];
      if (!cur || cur.level < level) {
        const type = { 2: '1', 4: 'A', 5: 'a', 6: 'I', 7: 'i' }[Number(format?.glyphType) as 2 | 4 | 5 | 6 | 7];
        const glyph = format?.glyphFormat;
        html += kind === 'ol' ? `<ol${Number.isInteger(number) ? ` start="${number}"` : ''}${type ? ` type="${type}"` : ''}${glyph ? ` data-list-glyph="${esc(glyph)}"` : ''}>` : openTag(kind);
        open.push({ kind, level, id });
      } else {
        html += '</li>';
      }
      html += `${liTag(kind, item.bullet.checked)}<p${attrs(item)}>${item.html}</p>`;
      continue;
    }
    closeTo(-1);
    if (item.kind === 'raw') { html += item.html; continue; }
    html += `<${item.tag}${attrs(item)}>${item.html}</${item.tag}>`;
  }
  closeTo(-1);
  return html;
}

/** Обычный текст документа: абзацы — строками, таблица — ячейки через табуляцию, без служебных символов. */
export function univerToText(snapshot: Snapshot): string {
  const stream = String(snapshot.body?.dataStream || '');
  let out = '';
  for (const ch of stream) {
    if (ch === '\r' || ch === '\x0E' || ch === '\f') out += '\n';
    else if (ch === '\x1D') out += '\t';
    else if (ch === '\t' || ch >= ' ') out += ch;
  }
  return out.replace(/\t\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
