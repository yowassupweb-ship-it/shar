import { strFromU8, unzip } from 'fflate';
import { emptySnapshot, type DocSnapshot } from './docSnapshot';
import { pmToUniver, type DocNode } from './pmToUniver';

type Props = Record<string, unknown>;
type UploadImage = (blob: Blob, name: string) => Promise<string>;
const elem = (node: Element | undefined | null, name: string) => Array.from(node?.children || []).find((child) => child.localName === name);
const children = (node: Element | undefined | null, name: string) => Array.from(node?.children || []).filter((child) => child.localName === name);
const attr = (node: Element | undefined | null, name = 'val') =>
  Array.from(node?.attributes || []).find((a) => a.localName === name)?.value;
const num = (value: string | undefined) => value === undefined || !Number.isFinite(Number(value)) ? undefined : Number(value);
const on = (value: string | undefined) => !['false', 'off', '0', 'none'].includes(value ?? '');
const color = (value: string | undefined) => /^[\da-f]{6}$/i.test(value ?? '') ? '#' + value : undefined;
const px = (value: string | undefined) => num(value) === undefined ? undefined : Number(value) / 15;
const pt = (value: string | undefined) => num(value) === undefined ? undefined : Number(value) / 20;
const unit = (value: number | undefined) => value === undefined ? undefined : { v: value };
const alignments: Record<string, string> = { left: 'left', start: 'left', center: 'center', right: 'right', end: 'right', both: 'justify', distribute: 'justify' };
const highlight: Record<string, string> = {
  black: '#000000', blue: '#0000ff', cyan: '#00ffff', green: '#00ff00',
  magenta: '#ff00ff', red: '#ff0000', yellow: '#ffff00', white: '#ffffff',
  darkBlue: '#000080', darkCyan: '#008080', darkGreen: '#008000', darkMagenta: '#800080',
  darkRed: '#800000', darkYellow: '#808000', darkGray: '#808080', lightGray: '#c0c0c0',
};

function normalizePart(part: string, target: string): string {
  const parts: string[] = [];
  for (const piece of (target.startsWith('/') ? target : part.slice(0, part.lastIndexOf('/') + 1) + target).split('/')) {
    if (piece === '..') parts.pop();
    else if (piece && piece !== '.') parts.push(piece);
  }
  return parts.join('/');
}

function mergeProperties(...sources: Array<Element | undefined>): Map<string, Element> {
  const result = new Map<string, Element>();
  for (const source of sources) for (const child of source?.children || []) {
    const current = result.get(child.localName);
    // Word наследует атрибуты этих составных свойств по отдельности.
    if (current && ['spacing', 'ind', 'rFonts', 'numPr', 'lang'].includes(child.localName)) {
      const merged = current.cloneNode(true) as Element;
      for (const a of child.attributes) merged.setAttributeNS(a.namespaceURI, a.name, a.value);
      for (const item of child.children) {
        elem(merged, item.localName)?.remove();
        merged.append(item.cloneNode(true));
      }
      result.set(child.localName, merged);
    } else result.set(child.localName, child);
  }
  return result;
}

const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml', webp: 'image/webp', tif: 'image/tiff', tiff: 'image/tiff', emf: 'image/emf', wmf: 'image/wmf' };

function cellMargins(source: Element | undefined): Props | undefined {
  if (!source) return undefined;
  return Object.fromEntries([['start', 'left'], ['end', 'right'], ['top', 'top'], ['bottom', 'bottom']].flatMap(([side, old]) => {
    const value = px(attr(elem(source, side) ?? elem(source, old), 'w'));
    return value !== undefined ? [[side, unit(value)]] : [];
  }));
}

function cellBorder(source: Element | undefined): Props | undefined {
  if (!source) return undefined;
  const type = attr(source) || 'single';
  const width = ['nil', 'none'].includes(type) ? 0 : (num(attr(source, 'sz')) ?? 4) / 6;
  return { color: { rgb: color(attr(source, 'color')) || '#000000' }, width: unit(width),
    dashStyle: type === 'dotted' ? 2 : type.startsWith('dash') ? 3 : 1 };
}

/** Word → общий снимок редакторов. Стили интерпретируются до записи, таблицы и списки остаются редактируемыми. */
export async function importWordDocument(data: ArrayBuffer, title: string, upload: UploadImage): Promise<DocSnapshot> {
  let unpacked = 0;
  const zip = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
    unzip(new Uint8Array(data), {
      filter: ({ name, originalSize }) => {
        const wanted = name === '_rels/.rels' || name.startsWith('word/');
        if (wanted) unpacked += originalSize;
        if (wanted && (originalSize > 80 * 1024 * 1024 || unpacked > 256 * 1024 * 1024)) throw new Error('Файл Word слишком большой для импорта');
        return wanted;
      },
    }, (error, files) => error ? reject(error) : resolve(files));
  });
  const xml = (part: string) => {
    const bytes = zip[part];
    if (!bytes) return undefined;
    const parsed = new DOMParser().parseFromString(strFromU8(bytes), 'application/xml');
    if (parsed.querySelector('parsererror')) throw new Error('Повреждена разметка файла Word');
    return parsed.documentElement;
  };
  const docPath = normalizePart('', attr(children(xml('_rels/.rels'), 'Relationship').find((rel) => attr(rel, 'Type')?.endsWith('/officeDocument')), 'Target') || 'word/document.xml');
  const doc = elem(xml(docPath), 'body');
  if (!doc) throw new Error('В файле Word не найден документ');
  const base = emptySnapshot(title);
  const relationships = (part: string) => new Map(children(xml(part.replace(/([^/]+)$/, '_rels/$1.rels')), 'Relationship').map((rel) => [attr(rel, 'Id'), rel]));
  const mainRels = relationships(docPath);
  const related = (type: string, fallback: string) => {
    const rel = [...mainRels.values()].find((r) => attr(r, 'Type')?.endsWith('/' + type));
    return xml(normalizePart(docPath, attr(rel, 'Target') || fallback));
  };
  const styles = related('styles', 'styles.xml');
  const defaults = elem(styles, 'docDefaults');
  const pDefault = elem(elem(defaults, 'pPrDefault'), 'pPr');
  const rDefault = elem(elem(defaults, 'rPrDefault'), 'rPr');
  const styleList = children(styles, 'style');
  const styleById = new Map(styleList.map((style) => [attr(style, 'styleId'), style]));
  const normal = styleList.find((style) => attr(style, 'type') === 'paragraph' && attr(style, 'default') === '1');
  const theme = related('theme', 'theme/theme1.xml');
  const themeFonts = theme && Array.from(theme.getElementsByTagNameNS('*', 'fontScheme'))[0];
  const themeFont = (key?: string) => key ? attr(elem(elem(themeFonts, key.startsWith('major') ? 'majorFont' : 'minorFont'), 'latin'), 'typeface') : undefined;
  const defaultFonts = elem(rDefault, 'rFonts');
  const defaultFont = attr(defaultFonts, 'ascii') || attr(defaultFonts, 'hAnsi') || themeFont(attr(defaultFonts, 'asciiTheme') || attr(defaultFonts, 'hAnsiTheme')) || 'Calibri';
  base.documentStyle!.textStyle = { ff: defaultFont, fs: (num(attr(elem(rDefault, 'sz'))) ?? 22) / 2 };
  const styleChain = (id: string | undefined): Element[] => {
    const chain: Element[] = [];
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      seen.add(id);
      const style = styleById.get(id);
      if (!style) break;
      chain.unshift(style);
      id = attr(elem(style, 'basedOn'));
    }
    return chain;
  };

  const numbering = related('numbering', 'numbering.xml');
  const abstracts = new Map(children(numbering, 'abstractNum').map((n) => [attr(n, 'abstractNumId'), n]));
  const numbers = new Map(children(numbering, 'num').map((n) => [attr(n, 'numId'), n]));
  const lists = (base.lists = {}) as Record<string, { listType: string; nestingLevel: Props[] }>;
  const numbered = new Set<string>();
  const getBullet = (pr: Map<string, Element>) => {
    const numPr = pr.get('numPr');
    const id = attr(elem(numPr, 'numId'));
    if (!id || id === '0') return undefined;
    const nestingLevel = Math.min(8, Math.max(0, num(attr(elem(numPr, 'ilvl'))) ?? 0));
    const instance = numbers.get(id);
    const abstract = abstracts.get(attr(elem(instance, 'abstractNumId')));
    const override = children(instance, 'lvlOverride').find((level) => Number(attr(level, 'ilvl')) === nestingLevel);
    const level = elem(override, 'lvl') || children(abstract, 'lvl').find((l) => Number(attr(l, 'ilvl')) === nestingLevel);
    const format = attr(elem(level, 'numFmt'));
    const text = attr(elem(level, 'lvlText'));
    const listType = format === 'bullet' ? (text === '☑' ? 'CHECK_LIST_CHECKED' : text === '☐' ? 'CHECK_LIST' : 'BULLET_LIST') : 'ORDER_LIST';
    const listId = base.id + '-list-' + id;
    const glyphs: Record<string, number> = { bullet: 0, none: 1, decimal: 2, decimalZero: 3, upperLetter: 4, lowerLetter: 5, upperRoman: 6, lowerRoman: 7 };
    const list = lists[listId] ??= { listType, nestingLevel: Array.from({ length: 9 }, (_, i) => ({
      bulletAlignment: 1, glyphFormat: '%' + (i + 1) + '.', startNumber: 1, glyphType: 2,
      paragraphProperties: { indentStart: unit(21 * (i + 1)), hanging: unit(21) },
    })) };
    const style = list.nestingLevel[nestingLevel];
    style.glyphType = glyphs[format || 'decimal'] ?? 2;
    if (text) {
      if (format === 'bullet') style.glyphSymbol = text;
      else style.glyphFormat = text;
    }
    const key = id + ':' + nestingLevel;
    const startNumber = numbered.has(key) ? undefined : num(attr(elem(override, 'startOverride')) ?? attr(elem(level, 'start')));
    numbered.add(key);
    return { listId, listType, nestingLevel, startNumber };
  };

  const uploaded = new Map<string, Promise<string>>();
  const readImage = async (node: Element, part: string, rels: ReturnType<typeof relationships>): Promise<DocNode | undefined> => {
    const embedded = Array.from(node.getElementsByTagNameNS('*', 'blip'))[0];
    const vml = Array.from(node.getElementsByTagNameNS('*', 'imagedata'))[0];
    const rel = rels.get(attr(embedded, 'embed') ?? attr(vml, 'id'));
    const target = attr(rel, 'Target');
    if (!target || attr(rel, 'TargetMode') === 'External') return undefined;
    const path = normalizePart(part, target);
    const bytes = zip[path];
    if (!bytes) return undefined;
    const extension = path.split('.').pop()?.toLowerCase() || '';
    const mime = MIME[extension];
    if (!mime) return undefined;
    let url = uploaded.get(path);
    if (!url) {
      url = upload(new Blob([new Uint8Array(bytes)], { type: mime }), path.split('/').pop() || 'image.' + extension);
      uploaded.set(path, url);
    }
    const extent = Array.from(node.getElementsByTagNameNS('*', 'extent'))[0];
    const pictureProperties = Array.from(node.getElementsByTagNameNS('*', 'docPr'))[0];
    return { type: 'image', attrs: {
      src: await url, alt: attr(pictureProperties, 'descr'), title: attr(pictureProperties, 'title'),
      width: (num(attr(extent, 'cx')) ?? 0) / 9525 || undefined,
      height: (num(attr(extent, 'cy')) ?? 0) / 9525 || undefined,
    } };
  };

  const asMarks = (properties: Map<string, Element>, href?: string): NonNullable<DocNode['marks']> => {
    const val = (key: string) => attr(properties.get(key));
    const marks: NonNullable<DocNode['marks']> = [];
    for (const [source, type] of [['b', 'bold'], ['i', 'italic'], ['u', 'underline'], ['strike', 'strike']]) {
      if (properties.has(source) && on(val(source))) marks.push({ type });
    }
    const vertical = val('vertAlign');
    if (vertical === 'superscript' || vertical === 'subscript') marks.push({ type: vertical });
    const fonts = properties.get('rFonts');
    const fontFamily = attr(fonts, 'ascii') || attr(fonts, 'hAnsi') || themeFont(attr(fonts, 'asciiTheme') || attr(fonts, 'hAnsiTheme'));
    const size = num(val('sz'));
    const attrs = { fontFamily, fontSize: size ? (size / 2) + 'pt' : undefined,
      color: color(val('color')), backgroundColor: highlight[val('highlight') || ''] || color(attr(properties.get('shd'), 'fill')) };
    if (Object.values(attrs).some(Boolean)) marks.push({ type: 'textStyle', attrs });
    if (href && /^(https?:|mailto:|tel:|#|\/)/i.test(href)) marks.push({ type: 'link', attrs: { href } });
    return marks;
  };

  const readParagraph = async (p: Element, part: string, rels: ReturnType<typeof relationships>): Promise<DocNode[]> => {
    const pPr = elem(p, 'pPr');
    const styleId = attr(elem(pPr, 'pStyle')) || attr(normal, 'styleId');
    const inherited = styleChain(styleId);
    const properties = mergeProperties(pDefault, ...inherited.map((style) => elem(style, 'pPr')), pPr);
    const runDefaults = [rDefault, ...inherited.map((style) => elem(style, 'rPr'))];
    const styleName = attr(elem(inherited.at(-1), 'name')) || styleId || '';
    const outline = num(attr(properties.get('outlineLvl')));
    const heading = (outline !== undefined && outline <= 8 ? outline + 1 : Number(/^heading\s*(\d)$/i.exec(styleName)?.[1])) || 0;
    const named = /^title$/i.test(styleName) ? 2 : /^subtitle$/i.test(styleName) ? 3 : undefined;
    const alignment = alignments[attr(properties.get('jc')) || ''];
    const spacing = properties.get('spacing');
    const indent = properties.get('ind');
    const line = num(attr(spacing, 'line'));
    const lineRule = attr(spacing, 'lineRule');
    const ps: Props = {
      namedStyleType: named, outlineLevel: heading ? heading - 1 : outline,
      lineSpacing: line === undefined ? undefined : lineRule === 'exact' || lineRule === 'atLeast' ? line / 20 : line / 240,
      spacingRule: lineRule === 'exact' ? 2 : lineRule === 'atLeast' ? 1 : undefined,
      spaceAbove: unit(pt(attr(spacing, 'before'))), spaceBelow: unit(pt(attr(spacing, 'after'))),
      indentStart: unit(pt(attr(indent, 'start') ?? attr(indent, 'left'))),
      indentEnd: unit(pt(attr(indent, 'end') ?? attr(indent, 'right'))),
      indentFirstLine: unit(pt(attr(indent, 'firstLine')) ?? (attr(indent, 'hanging') ? -Number(attr(indent, 'hanging')) / 20 : undefined)),
      __bullet: getBullet(properties),
    };
    for (const key of ['keepNext', 'keepLines', 'widowControl', 'pageBreakBefore']) {
      if (properties.has(key)) ps[key] = Number(on(attr(properties.get(key))));
    }
    const groups: DocNode[][] = [[]];
    const append = (node: DocNode) => groups[groups.length - 1].push(node);
    const fields: Array<{ instruction: string; cached: DocNode[]; result: boolean }> = [];
    const emit = (node: DocNode) => {
      const field = fields.at(-1);
      if (field) { if (field.result) field.cached.push(node); }
      else append(node);
    };
    const finishField = (instruction: string, cached: DocNode[]) => {
      const type = instruction.trim().split(/\s+/)[0].toUpperCase();
      if (type !== 'PAGE' && type !== 'NUMPAGES') { cached.forEach(emit); return; }
      const cachedResult = cached.map((node) => node.text || '').join('') || '1';
      emit({ type: 'wordField', attrs: { field: { properties: { fieldType: type, cachedResult } } } });
    };
    const walk = async (container: Element, href?: string) => {
      for (const item of container.children) {
        if (item.localName === 'hyperlink') {
          const anchor = attr(item, 'anchor');
          await walk(item, attr(rels.get(attr(item, 'id')), 'Target') || (anchor ? '#' + anchor : undefined));
        } else if (item.localName === 'r') {
          const rPr = elem(item, 'rPr');
          const marks = asMarks(mergeProperties(...runDefaults, ...styleChain(attr(elem(rPr, 'rStyle'))).map((style) => elem(style, 'rPr')), rPr), href);
          for (const value of item.children) {
            switch (value.localName) {
              case 't': if (value.textContent) emit({ type: 'text', text: value.textContent, marks }); break;
              case 'tab': emit({ type: 'text', text: '\t', marks }); break;
              case 'noBreakHyphen': emit({ type: 'text', text: '‑', marks }); break;
              case 'softHyphen': emit({ type: 'text', text: '\u00ad', marks }); break;
              case 'instrText': {
                const field = fields.at(-1);
                if (field && !field.result) field.instruction += value.textContent || '';
                break;
              }
              case 'fldChar': {
                const marker = attr(value, 'fldCharType');
                if (marker === 'begin') fields.push({ instruction: '', cached: [], result: false });
                else if (marker === 'separate' && fields.length) fields.at(-1)!.result = true;
                else if (marker === 'end' && fields.length) {
                  const field = fields.pop()!;
                  finishField(field.instruction, field.cached);
                }
                break;
              }
              case 'br': case 'cr':
                if (attr(value, 'type') === 'page') groups.push([]);
                else emit({ type: 'hardBreak', attrs: { breakType: attr(value, 'type') === 'column' ? 'column' : undefined } });
                break;
              case 'drawing': case 'pict': {
                const picture = await readImage(value, part, rels);
                if (picture) emit(picture);
                break;
              }
              default: break;
            }
          }
        } else if (item.localName === 'fldSimple') {
          const field = { instruction: attr(item, 'instr') || '', cached: [], result: true };
          fields.push(field);
          await walk(item, href);
          fields.pop();
          finishField(field.instruction, field.cached);
        } else if (['sdt', 'sdtContent', 'smartTag', 'customXml', 'ins', 'moveTo'].includes(item.localName)) {
          await walk(item, href);
        }
      }
    };
    await walk(p);
    const level = named === 2 ? 1 : named === 3 ? 2 : Math.min(6, heading);
    return groups.map((content, index) => ({
      type: level ? 'heading' : 'paragraph',
      attrs: { level, textAlign: alignment, ps: index ? { ...ps, __bullet: undefined, pageBreakBefore: 1 } : ps },
      content,
    }));
  };

  const readBlocks = async (container: Element, part: string, rels: ReturnType<typeof relationships>, withSections = false): Promise<DocNode[]> => {
    const blocks: DocNode[] = [];
    for (const item of container.children) {
      if (item.localName === 'p') {
        const paragraphs = await readParagraph(item, part, rels);
        const section = withSections ? elem(elem(item, 'pPr'), 'sectPr') : undefined;
        if (section) Object.assign(paragraphs.at(-1)!.attrs!.ps as Props, { __section: await sectionProperties(section) });
        blocks.push(...paragraphs);
      } else if (item.localName === 'tbl') {
        const widths = children(elem(item, 'tblGrid'), 'gridCol').map((col) => px(attr(col, 'w')) || 0);
        const tablePr = elem(item, 'tblPr');
        const tableWidth = elem(tablePr, 'tblW');
        const tableBorders = elem(tablePr, 'tblBorders');
        const tableMargin = cellMargins(elem(tablePr, 'tblCellMar'));
        const tableAlignment = { left: 0, start: 0, center: 1, right: 2, end: 2 }[attr(elem(tablePr, 'jc')) || 'left'];
        const rows: DocNode[] = [];
        const sourceRows = children(item, 'tr');
        let active = new Map<number, Props>();
        for (const row of sourceRows) {
          const rowPr = elem(row, 'trPr');
          const height = elem(rowPr, 'trHeight');
          const heightRule = attr(height, 'hRule');
          const cells: DocNode[] = [];
          const nextActive = new Map<number, Props>();
          let col = 0;
          for (const cell of children(row, 'tc')) {
            const prop = elem(cell, 'tcPr');
            const borders = elem(prop, 'tcBorders');
            const span = Math.max(1, num(attr(elem(prop, 'gridSpan'))) ?? 1);
            const vertical = elem(prop, 'vMerge');
            const prior = active.get(col);
            if (vertical && attr(vertical) !== 'restart' && prior) {
              prior.rowspan = Number(prior.rowspan || 1) + 1;
              nextActive.set(col, prior);
            } else {
              const colwidth = widths.slice(col, col + span);
              const attrs = { colspan: span, rowspan: 1, colwidth: colwidth.every(Boolean) ? colwidth : null,
                background: color(attr(elem(prop, 'shd'), 'fill')),
                src: { margin: cellMargins(elem(prop, 'tcMar')), vAlign: { top: 2, center: 3, bottom: 4 }[attr(elem(prop, 'vAlign')) || 'top'],
                  borderTop: cellBorder(elem(borders, 'top') ?? elem(tableBorders, rows.length ? 'insideH' : 'top')),
                  borderBottom: cellBorder(elem(borders, 'bottom') ?? elem(tableBorders, rows.length === sourceRows.length - 1 ? 'bottom' : 'insideH')),
                  borderLeft: cellBorder(elem(borders, 'start') ?? elem(borders, 'left') ?? elem(tableBorders, col ? 'insideV' : 'left')),
                  borderRight: cellBorder(elem(borders, 'end') ?? elem(borders, 'right') ?? elem(tableBorders, col + span === widths.length ? 'right' : 'insideV')),
                } };
              cells.push({ type: 'tableCell', attrs, content: await readBlocks(cell, part, rels) });
              if (vertical) nextActive.set(col, attrs);
            }
            col += span;
          }
          active = nextActive;
          rows.push({ type: 'tableRow', attrs: { src: { repeatHeaderRow: elem(rowPr, 'tblHeader') ? Number(on(attr(elem(rowPr, 'tblHeader')))) : undefined,
            cantSplit: elem(rowPr, 'cantSplit') ? Number(on(attr(elem(rowPr, 'cantSplit')))) : undefined,
            trHeight: height ? { val: unit(px(attr(height))), hRule: heightRule === 'exact' ? 2 : heightRule === 'atLeast' ? 1 : 0 } : undefined } }, content: cells });
        }
        const tableColumns = widths.map((w) => ({ size: { type: 1, width: unit(w) } }));
        blocks.push({ type: 'table', attrs: { src: { tableColumns,
          align: tableAlignment, layout: attr(elem(tablePr, 'tblLayout'), 'type') === 'fixed' ? 1 : 0,
          ...(tableMargin ? { cellMargin: { start: unit(10), end: unit(10), bottom: unit(5), top: unit(5), ...tableMargin } } : {}),
          ...(attr(tableWidth, 'type') === 'dxa' ? { size: { type: 1, width: unit(px(attr(tableWidth, 'w'))) } } : {}),
        } }, content: rows });
      } else if (['sdt', 'sdtContent', 'customXml', 'ins', 'moveTo'].includes(item.localName)) {
        blocks.push(...await readBlocks(item, part, rels, withSections));
      }
    }
    return blocks;
  };

  const loadedSegments = new Map<string, string>();
  const allDrawings: Record<string, Record<string, unknown>> = {};
  async function sectionProperties(section: Element): Promise<Props> {
    const size = elem(section, 'pgSz');
    const margin = elem(section, 'pgMar');
    const width = px(attr(size, 'w'));
    const height = px(attr(size, 'h'));
    const sectionType: Record<string, number> = { continuous: 1, nextColumn: 2, nextPage: 3, evenPage: 4, oddPage: 5 };
    const props: Props = { ...(width && height ? { pageSize: { width, height } } : {}),
      sectionType: sectionType[attr(elem(section, 'type')) || 'nextPage'], useFirstPageHeaderFooter: elem(section, 'titlePg') ? 1 : 0 };
    for (const key of ['Top', 'Right', 'Bottom', 'Left', 'Header', 'Footer']) {
      const value = px(attr(margin, key.toLowerCase()));
      if (value !== undefined) props['margin' + key] = value;
    }
    for (const kind of ['header', 'footer'] as const) {
      for (const reference of children(section, kind + 'Reference')) {
        const rel = mainRels.get(attr(reference, 'id'));
        const target = attr(rel, 'Target');
        if (!target) continue;
        const path = normalizePart(docPath, target);
        const source = xml(path);
        if (!source) continue;
        let id = loadedSegments.get(path);
        if (!id) {
          id = base.id + '-' + kind + '-' + loadedSegments.size;
          const segment = pmToUniver({ type: 'doc', content: await readBlocks(source, path, relationships(path)) }, { ...emptySnapshot(), id: base.id });
          const map = base[kind + 's'] as Record<string, Props>;
          map[id] = { [kind + 'Id']: id, body: segment.body };
          Object.assign(allDrawings, segment.drawings);
          loadedSegments.set(path, id);
        }
        const variant = { default: 'default', first: 'firstPage', even: 'evenPage' }[attr(reference, 'type') || 'default'];
        if (variant) props[variant + (kind === 'header' ? 'HeaderId' : 'FooterId')] = id;
      }
    }
    return props;
  }
  const blocks = await readBlocks(doc, docPath, mainRels, true);
  const finalSection = elem(doc, 'sectPr');
  if (finalSection) {
    const final = await sectionProperties(finalSection);
    const first = blocks.map((block) => (block.attrs?.ps as Props | undefined)?.__section as Props | undefined).find(Boolean);
    base.documentStyle = { ...base.documentStyle, ...first || final };
    base.body.sectionBreaks = [{ ...base.body.sectionBreaks![0], ...final }];
  }
  if (elem(related('settings', 'settings.xml'), 'evenAndOddHeaders')) base.documentStyle!.evenAndOddHeaders = 1;
  base.drawings = allDrawings;
  return pmToUniver({ type: 'doc', content: blocks }, base) as DocSnapshot;
}
