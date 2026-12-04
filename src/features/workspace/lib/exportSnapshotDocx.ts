import type { DocSnapshot } from './docSnapshot';
import { univerToHtml } from './univerHtml';
import type { IParagraphOptions, IRunOptions, ISectionOptions, Table, Paragraph, ParagraphChild } from 'docx';

type Props = Record<string, unknown>;
type Block = Paragraph | Table;
type Layout = NonNullable<DocSnapshot['documentStyle']>;
type Part = { body: DocSnapshot['body'] };
const data = (element: Element, name: string): Props => {
  try { return JSON.parse(element.getAttribute('data-' + name) || '{}') as Props; } catch { return {}; }
};
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const unit = (value: unknown) => number(typeof value === 'object' && value ? (value as { v?: number }).v : value);
const twips = (value: number | undefined, scale: number) => value === undefined ? undefined : Math.round(value * scale);
const twipPx = (value: number | undefined) => twips(value, 15);
const twipPt = (value: number | undefined) => twips(value, 20);
const asBoolean = (value: unknown) => value === undefined ? undefined : Boolean(value);
function hex(value?: string): string | undefined {
  const match = /^(?:#([0-9a-f]{6})|rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\))$/i.exec(value ?? '');
  return match?.[1]?.toUpperCase() ?? (match ? match.slice(2).map((part) => (+part).toString(16).padStart(2, '0')).join('').toUpperCase() : undefined);
}

export async function snapshotToDocx(title: string, snapshot: DocSnapshot): Promise<Blob> {
  const word = await import('docx');
  const source = (body: DocSnapshot['body']) => {
    const html = univerToHtml({ ...snapshot, body } as Parameters<typeof univerToHtml>[0], { editor: true });
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    return Array.from(parsed.body.children) as HTMLElement[];
  };
  const numbering: NonNullable<ConstructorParameters<typeof word.Document>[0]['numbering']>['config'][number][] = [];
  const images = new Map<string, Promise<{ bytes: Uint8Array<ArrayBuffer>; type: 'png' | 'jpg' | 'gif' | 'bmp' } | undefined>>();
  const margins = (raw: unknown) => {
    if (!raw) return undefined;
    const margin = raw as Props;
    return { top: twipPx(unit(margin.top)), bottom: twipPx(unit(margin.bottom)), left: twipPx(unit(margin.start)), right: twipPx(unit(margin.end)) };
  };
  const border = (raw: unknown) => {
    if (!raw) return undefined;
    const b = raw as { width?: unknown; dashStyle?: number; color?: { rgb?: string } };
    const width = unit(b.width);
    return { size: twips(width, 6), color: hex(b.color?.rgb), style: width === 0 ? word.BorderStyle.NONE
      : b.dashStyle === 2 ? word.BorderStyle.DOTTED : b.dashStyle === 3 ? word.BorderStyle.DASHED : word.BorderStyle.SINGLE };
  };

  const image = async (node: HTMLElement): Promise<ParagraphChild> => {
    const url = node.getAttribute('src') || '';
    const alt = node.getAttribute('alt') || 'Изображение';
    let load = images.get(url);
    if (!load) {
      load = (async () => {
        try {
          const address = new URL(url, location.href);
          if (!['http:', 'https:', 'data:', 'blob:'].includes(address.protocol)) return undefined;
          const response = await fetch(address, { credentials: 'same-origin' });
          if (!response.ok) return undefined;
          const blob = await response.blob();
          const type = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/bmp': 'bmp' }[blob.type] as 'png' | 'jpg' | 'gif' | 'bmp' | undefined;
          if (type) return { bytes: new Uint8Array(await blob.arrayBuffer()), type };
          // Word не понимает WebP и часть SVG, которые редактор показывает. Встраиваем растровую копию.
          const localUrl = URL.createObjectURL(blob);
          try {
            const img = new Image();
            img.src = localUrl;
            await img.decode();
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            canvas.getContext('2d')?.drawImage(img, 0, 0);
            const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
            return png ? { bytes: new Uint8Array(await png.arrayBuffer()), type: 'png' } : undefined;
          } finally {
            URL.revokeObjectURL(localUrl);
          }
        } catch { return undefined; }
      })();
      images.set(url, load);
    }
    const result = await load;
    if (!result) return new word.TextRun({ text: '[' + alt + ']', italics: true });
    const width = Number(node.getAttribute('width')) || 320;
    const height = Number(node.getAttribute('height')) || 240;
    return new word.ImageRun({ type: result.type, data: result.bytes, transformation: { width, height }, altText: { title: alt, description: alt, name: alt } });
  };

  const runs = async (nodes: NodeListOf<ChildNode>, inherited: IRunOptions = {}): Promise<ParagraphChild[]> => {
    const result: ParagraphChild[] = [];
    for (const node of nodes) {
      if (node.nodeType === 3 && node.textContent) {
        const parts = node.textContent.split('\t');
        const text = parts.flatMap((part, index) => index ? [new word.Tab(), part] : [part]);
        result.push(new word.TextRun({ ...inherited, children: text }));
      } else if (node instanceof HTMLElement) {
        if (node.hasAttribute('data-word-field')) {
          const field = data(node, 'word-field').properties as Props | undefined;
          if (field?.fieldType === 'PAGE' || field?.fieldType === 'NUMPAGES') {
            result.push(new word.SimpleField(field.fieldType, String(field.cachedResult || '1')));
            continue;
          }
        }
        const style = node.style;
        const options: IRunOptions = { ...inherited,
          ...(style.color ? { color: hex(style.color) } : {}),
          ...(style.backgroundColor ? { shading: { fill: hex(style.backgroundColor) } } : {}),
          ...(style.fontFamily ? { font: style.fontFamily.replace(/^['"]|['"]$/g, '') } : {}),
          ...(style.fontSize ? { size: Math.round(parseFloat(style.fontSize) * (style.fontSize.endsWith('px') ? 1.5 : 2)) } : {}),
        };
        switch (node.tagName) {
          case 'STRONG': result.push(...await runs(node.childNodes, { ...options, bold: true })); break;
          case 'EM': result.push(...await runs(node.childNodes, { ...options, italics: true })); break;
          case 'U': result.push(...await runs(node.childNodes, { ...options, underline: {} })); break;
          case 'S': result.push(...await runs(node.childNodes, { ...options, strike: true })); break;
          case 'SUB': result.push(...await runs(node.childNodes, { ...options, subScript: true })); break;
          case 'SUP': result.push(...await runs(node.childNodes, { ...options, superScript: true })); break;
          case 'BR':
            result.push(node.dataset.breakType === 'column' ? new word.ColumnBreak() : new word.TextRun({ ...options, break: 1 }));
            break;
          case 'IMG': result.push(await image(node)); break;
          case 'A': {
            const href = node.getAttribute('href') || '';
            const content = await runs(node.childNodes, { color: '1155CC', underline: {}, ...options });
            if (href.startsWith('#')) result.push(new word.InternalHyperlink({ anchor: href.slice(1), children: content }));
            else if (/^(https?:|mailto:|tel:)/i.test(href)) result.push(new word.ExternalHyperlink({ link: href, children: content }));
            else result.push(...content);
            break;
          }
          default: result.push(...await runs(node.childNodes, options));
        }
      }
    }
    return result;
  };

  const alignment = (value: string) => ({ left: word.AlignmentType.LEFT, center: word.AlignmentType.CENTER,
    right: word.AlignmentType.RIGHT, justify: word.AlignmentType.JUSTIFIED }[value]);
  const paragraph = async (node: HTMLElement, special: Partial<IParagraphOptions> = {}) => {
    const ps = data(node, 'ps');
    const named = Number(ps.namedStyleType);
    const level = Number(ps.outlineLevel) + 1 || Number(node.tagName.slice(1));
    const headings = [word.HeadingLevel.HEADING_1, word.HeadingLevel.HEADING_2, word.HeadingLevel.HEADING_3,
      word.HeadingLevel.HEADING_4, word.HeadingLevel.HEADING_5, word.HeadingLevel.HEADING_6];
    const heading = named === 2 ? word.HeadingLevel.TITLE : named === 3 ? undefined
      : level >= 1 && level <= 6 ? headings[level - 1] : undefined;
    const indent = unit(ps.indentFirstLine);
    const lineRule = ps.spacingRule === 1 ? word.LineRuleType.AT_LEAST : ps.spacingRule === 2 ? word.LineRuleType.EXACT : word.LineRuleType.AUTO;
    return new word.Paragraph({
      heading, ...(named === 3 ? { style: 'Subtitle' } : {}), alignment: alignment(node.style.textAlign),
      spacing: { before: twipPt(unit(ps.spaceAbove)), after: twipPt(unit(ps.spaceBelow)),
        line: twips(number(ps.lineSpacing), lineRule === word.LineRuleType.AUTO ? 240 : 20), lineRule },
      indent: { left: twipPt(unit(ps.indentStart)), right: twipPt(unit(ps.indentEnd)),
        firstLine: indent !== undefined && indent >= 0 ? twipPt(indent) : undefined,
        hanging: indent !== undefined && indent < 0 ? twipPt(-indent) : undefined },
      keepNext: asBoolean(ps.keepNext), keepLines: asBoolean(ps.keepLines),
      widowControl: asBoolean(ps.widowControl), pageBreakBefore: asBoolean(ps.pageBreakBefore),
      children: await runs(node.childNodes),
      ...special,
    });
  };

  const blocks = async (elements: HTMLElement[], depth = 0): Promise<Block[]> => {
    const result: Block[] = [];
    for (const element of elements) {
      switch (element.tagName) {
        case 'P': case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6':
          result.push(await paragraph(element)); break;
        case 'HR': result.push(new word.Paragraph({ children: [new word.PageBreak()] })); break;
        case 'OL': case 'UL': {
          const ordered = element.tagName === 'OL';
          const level = Math.min(depth, 8);
          const items = Array.from(element.children) as HTMLElement[];
          const taskList = element.dataset.type === 'taskList';
          const makeNumbering = (marker: string) => {
            const reference = 'shar-list-' + numbering.length;
            const formats: Record<string, typeof word.LevelFormat[keyof typeof word.LevelFormat]> = {
              A: word.LevelFormat.UPPER_LETTER, a: word.LevelFormat.LOWER_LETTER, I: word.LevelFormat.UPPER_ROMAN, i: word.LevelFormat.LOWER_ROMAN,
            };
            const format = ordered ? formats[element.getAttribute('type') || '1'] || word.LevelFormat.DECIMAL : word.LevelFormat.BULLET;
            numbering.push({ reference, levels: [{ level, format,
              text: ordered ? element.dataset.listGlyph || '%' + (level + 1) + '.' : marker, start: Number(element.getAttribute('start') ?? 1),
              alignment: word.AlignmentType.LEFT, style: { paragraph: { indent: { left: 540 + level * 360, hanging: 270 } } } }] });
            return reference;
          };
          const reference = makeNumbering('•');
          for (const item of items) {
            const [lead, ...tail] = Array.from(item.children) as HTMLElement[];
            const ref = taskList ? makeNumbering(item.dataset.checked === 'true' ? '☑' : '☐') : reference;
            if (lead) result.push(await paragraph(lead, { numbering: { reference: ref, level } }));
            result.push(...await blocks(tail, depth + 1));
          }
          break;
        }
        case 'TABLE': {
          const table = element as HTMLTableElement;
          const tableProps = data(table, 'table');
          const cells = (row: HTMLTableRowElement) => Array.from(row.cells);
          const columnWidths: number[] = [];
          const active: number[] = [];
          const rows: InstanceType<typeof word.TableRow>[] = [];
          for (const [rowIndex, row] of Array.from(table.rows).entries()) {
            let col = 0;
            const output: InstanceType<typeof word.TableCell>[] = [];
            for (const cell of cells(row)) {
              while ((active[col] || 0) > rowIndex) col += 1;
              const spans = cell.getAttribute('data-colwidth')?.split(',') ?? [];
              for (let offset = 0; offset < cell.colSpan; offset += 1) {
                const width = Number(spans[offset]);
                if (width > 0) columnWidths[col + offset] ||= twipPx(width)!;
                active[col + offset] = rowIndex + cell.rowSpan;
              }
              col += cell.colSpan;
              const content = await blocks(Array.from(cell.children) as HTMLElement[], depth);
              if (!content.length) content.push(new word.Paragraph({}));
              const fill = hex(cell.style.backgroundColor);
              const cp = data(cell, 'cell');
              const verticalAlign = { 2: word.VerticalAlignTable.TOP, 3: word.VerticalAlignTable.CENTER,
                4: word.VerticalAlignTable.BOTTOM }[Number(cp.vAlign) as 2 | 3 | 4];
              output.push(new word.TableCell({ children: content,
                columnSpan: cell.colSpan > 1 ? cell.colSpan : undefined, rowSpan: cell.rowSpan > 1 ? cell.rowSpan : undefined,
                width: spans.length ? { type: word.WidthType.DXA, size: twipPx(spans.reduce((sum, width) => sum + Number(width), 0))! } : undefined,
                shading: fill ? { fill } : undefined, margins: margins(cp.margin), verticalAlign,
                borders: { top: border(cp.borderTop), right: border(cp.borderRight), bottom: border(cp.borderBottom), left: border(cp.borderLeft) },
              }));
            }
            const rp = data(row, 'row');
            const height = rp.trHeight as { val?: unknown; hRule?: number } | undefined;
            rows.push(new word.TableRow({ children: output, tableHeader: asBoolean(rp.repeatHeaderRow ?? rp.repeatHeader), cantSplit: asBoolean(rp.cantSplit),
              height: height ? { value: twipPx(unit(height.val)) ?? 0, rule: height.hRule === 2 ? word.HeightRule.EXACT : height.hRule === 1 ? word.HeightRule.ATLEAST : word.HeightRule.AUTO } : undefined }));
          }
          if (rows.length) {
            const size = tableProps.size as { width?: unknown; type?: number } | undefined;
            const width = size?.type === 1 ? twipPx(unit(size.width)) : undefined;
            result.push(new word.Table({ rows, ...(columnWidths.length && Array.from(columnWidths).every(Boolean) ? { columnWidths } : {}),
              width: width ? { size: width, type: word.WidthType.DXA } : undefined,
              margins: margins(tableProps.cellMargin),
              alignment: tableProps.align === 1 ? word.AlignmentType.CENTER : tableProps.align === 2 ? word.AlignmentType.RIGHT : word.AlignmentType.LEFT,
              layout: tableProps.layout === 0 ? word.TableLayoutType.AUTOFIT : columnWidths.length ? word.TableLayoutType.FIXED : undefined,
            }));
          }
          break;
        }
        default: break;
      }
    }
    return result;
  };

  const layout = snapshot.documentStyle || {};
  const makeSection = async (elements: HTMLElement[], style: Layout, references: Layout): Promise<ISectionOptions> => {
    const page = style.pageSize as { width?: number; height?: number } | undefined;
    const landscape = Boolean(page?.width && page.height && page.width > page.height);
    // docx переставляет ширину и высоту при landscape, значения передаются в портретном порядке.
    const size = page?.width && page.height ? { width: twipPx(landscape ? page.height : page.width)!, height: twipPx(landscape ? page.width : page.height)!,
      orientation: landscape ? word.PageOrientation.LANDSCAPE : word.PageOrientation.PORTRAIT } : undefined;
    const headers: Partial<Record<'default' | 'first' | 'even', InstanceType<typeof word.Header>>> = {};
    const footers: Partial<Record<'default' | 'first' | 'even', InstanceType<typeof word.Footer>>> = {};
    for (const [variant, field] of [['default', 'default'], ['first', 'firstPage'], ['even', 'evenPage']] as const) {
      const header = (snapshot.headers as Record<string, Part> | undefined)?.[String(references[field + 'HeaderId'] || '')];
      const footer = (snapshot.footers as Record<string, Part> | undefined)?.[String(references[field + 'FooterId'] || '')];
      if (header?.body) headers[variant] = new word.Header({ children: await blocks(source(header.body)) });
      if (footer?.body) footers[variant] = new word.Footer({ children: await blocks(source(footer.body)) });
    }
    const next = { 1: word.SectionType.CONTINUOUS, 2: word.SectionType.NEXT_COLUMN, 3: word.SectionType.NEXT_PAGE,
      4: word.SectionType.EVEN_PAGE, 5: word.SectionType.ODD_PAGE }[Number(style.sectionType) as 1 | 2 | 3 | 4 | 5];
    const content = await blocks(elements);
    return {
      children: content.length ? content : [new word.Paragraph({})], headers, footers,
      properties: { titlePage: asBoolean(style.useFirstPageHeaderFooter), type: next, page: { size, margin: {
        top: twipPx(number(style.marginTop)), bottom: twipPx(number(style.marginBottom)),
        left: twipPx(number(style.marginLeft)), right: twipPx(number(style.marginRight)),
        header: twipPx(number(style.marginHeader)), footer: twipPx(number(style.marginFooter)),
      } } },
    };
  };

  const sections: ISectionOptions[] = [];
  let pending: HTMLElement[] = [];
  let geometry = layout;
  for (const element of source(snapshot.body)) {
    pending.push(element);
    const section = data(element, 'ps').__section as Layout | undefined;
    if (!section) continue;
    geometry = { ...geometry, ...section };
    sections.push(await makeSection(pending, geometry, sections.length ? section : geometry));
    pending = [];
  }
  const tail = snapshot.body.sectionBreaks?.at(-1) || {};
  sections.push(await makeSection(pending, { ...geometry, ...tail }, sections.length ? tail : { ...layout, ...tail }));
  const defaults = layout.textStyle as { ff?: string; fs?: number } | undefined;
  const defaultParagraph = layout.defaultParagraphStyle as { lineSpacing?: number } | undefined;
  const named = (size: number, before: number, after: number, color?: string, italics = false) => ({
    run: { size: size * 2, bold: false, italics, color, font: defaults?.ff || 'Inter' },
    paragraph: { spacing: { before: twipPt(before), after: twipPt(after) }, keepNext: true, keepLines: true },
  });
  const file = new word.Document({
    title, creator: 'Шар', evenAndOddHeaderAndFooters: Boolean(layout.evenAndOddHeaders),
    styles: { default: {
      document: { run: { font: defaults?.ff || 'Inter', size: (defaults?.fs || 11) * 2 },
        paragraph: { spacing: { line: Math.round((defaultParagraph?.lineSpacing || 1.15) * 240), lineRule: word.LineRuleType.AUTO } } },
      title: named(26, 0, 6), heading1: named(20, 20, 6), heading2: named(16, 18, 6), heading3: named(14, 12, 4),
      heading4: named(12, 12, 4, '666666'), heading5: named(11, 12, 4, '666666'), heading6: named(11, 12, 4, '666666', true),
    }, paragraphStyles: [{ id: 'Subtitle', name: 'Subtitle', basedOn: 'Normal', ...named(15, 0, 16, '666666') }] },
    numbering: { config: numbering },
    sections,
  });
  return word.Packer.toBlob(file);
}
