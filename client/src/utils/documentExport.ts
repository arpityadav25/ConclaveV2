import type { FinalOutputPartKey, FinalOutputRecord } from '@/db/types';
import {
  FINAL_OUTPUT_MODE_LABELS,
  FINAL_OUTPUT_PART_KEYS,
  getFinalOutputMode,
  getFinalOutputPartLabels,
  getFinalOutputSectionSlug,
  resolveCitedSourcesForExport,
  sanitizeFilenamePart,
} from '@/engine/finalOutputLogic';
import { sanitizeResearchUrl } from '@/engine/research';
import { sanitizeModelOutput } from '@/engine/untrusted';
import { formatDownloadDate } from './plainText';
import { triggerBlobDownload } from './download';

export interface InlineTextRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
}

export type DocumentBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string; runs: InlineTextRun[] }
  | { kind: 'paragraph'; text: string; runs: InlineTextRun[] }
  | { kind: 'bullet'; level: number; text: string; runs: InlineTextRun[] }
  | { kind: 'numbered'; level: number; index: number; text: string; runs: InlineTextRun[] }
  | { kind: 'blockquote'; text: string; runs: InlineTextRun[] }
  | { kind: 'code'; text: string }
  | { kind: 'table'; rows: string[][] }
  | { kind: 'hr' };

export interface ExportDocumentPayload {
  title: string;
  metaLines: string[];
  sections: Array<{
    heading: string;
    bodyMarkdown: string;
  }>;
  baseFilename: string;
}

export interface BinaryExportResult {
  bytes: Uint8Array;
  blob: Blob;
  filename: string;
  mimeType: string;
  warning: string | null;
  unsupportedCharacters: string[];
}

function findBalancedClosingParen(input: string, openIdx: number): number {
  let depth = 0;
  for (let idx = openIdx; idx < input.length; idx += 1) {
    const ch = input[idx];
    if (ch === '\\' && idx + 1 < input.length) {
      idx += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return idx;
    }
  }
  return -1;
}

export function parseInlineMarkdown(raw: string): InlineTextRun[] {
  const runs: InlineTextRun[] = [];
  const pattern =
    /(\*\*[^*\n]+\*\*|(?<![\p{L}\p{N}])__[^_\n]+__(?![\p{L}\p{N}])|\*[^*\n]+\*|(?<![\p{L}\p{N}])_[^_\n]+_(?![\p{L}\p{N}])|`[^`\n]+`)/gu;

  const pushFormattedSegment = (segment: string) => {
    if (!segment) return;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    pattern.lastIndex = 0;

    while ((match = pattern.exec(segment)) !== null) {
      if (match.index > lastIndex) {
        runs.push({ text: segment.slice(lastIndex, match.index) });
      }
      const token = match[0];
      if (
        ((token.startsWith('**') && token.endsWith('**')) ||
          (token.startsWith('__') && token.endsWith('__'))) &&
        token.length > 4
      ) {
        runs.push({ text: token.slice(2, -2), bold: true });
      } else if (
        ((token.startsWith('*') && token.endsWith('*')) ||
          (token.startsWith('_') && token.endsWith('_'))) &&
        token.length > 2
      ) {
        runs.push({ text: token.slice(1, -1), italic: true });
      } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
        runs.push({ text: token.slice(1, -1), code: true });
      } else {
        runs.push({ text: token });
      }
      lastIndex = pattern.lastIndex;
    }

    if (lastIndex < segment.length) {
      runs.push({ text: segment.slice(lastIndex) });
    }
  };

  let cursor = 0;
  let plainStart = 0;
  while (cursor < raw.length) {
    if (raw[cursor] === '[') {
      const closeBracket = raw.indexOf(']', cursor + 1);
      if (
        closeBracket !== -1 &&
        !raw.slice(cursor + 1, closeBracket).includes('\n') &&
        raw[closeBracket + 1] === '('
      ) {
        const closeParen = findBalancedClosingParen(raw, closeBracket + 1);
        if (closeParen !== -1) {
          const label = raw.slice(cursor + 1, closeBracket).trim();
          const rawTarget = raw.slice(closeBracket + 2, closeParen).trim();
          const urlPart = rawTarget.replace(/\s+"[^"]*"$/, '').trim();
          if (label && urlPart && !/\s/.test(urlPart)) {
            pushFormattedSegment(raw.slice(plainStart, cursor));
            const safeUrl = /^(https?:|mailto:)/i.test(urlPart) ? urlPart : '';
            runs.push({
              text:
                safeUrl && label && label !== safeUrl
                  ? `${label} (${safeUrl})`
                  : label || safeUrl,
            });
            cursor = closeParen + 1;
            plainStart = cursor;
            continue;
          }
        }
      }
    }
    cursor += 1;
  }

  pushFormattedSegment(raw.slice(plainStart));
  return runs.length > 0 ? runs : [{ text: raw }];
}

function stripInlineMarks(raw: string): string {
  return parseInlineMarkdown(raw)
    .map((r) => r.text)
    .join('');
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => stripInlineMarks(cell.trim()));
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
}

export function parseMarkdownToBlocks(markdown: string): DocumentBlock[] {
  const lines = sanitizeModelOutput(markdown).replace(/\r\n?/g, '\n').split('\n');
  const blocks: DocumentBlock[] = [];
  let paragraphBuf: string[] = [];

  const flushParagraph = () => {
    if (paragraphBuf.length === 0) return;
    const raw = paragraphBuf.join(' ').trim();
    paragraphBuf = [];
    if (!raw) return;
    blocks.push({
      kind: 'paragraph',
      text: stripInlineMarks(raw),
      runs: parseInlineMarkdown(raw),
    });
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})([^\n]*)$/);
    if (fenceMatch) {
      flushParagraph();
      const markerChar = fenceMatch[1][0];
      const markerLen = fenceMatch[1].length;
      const closeRe = new RegExp(`^\\s{0,3}${markerChar}{${markerLen},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ kind: 'code', text: codeLines.join('\n') });
      continue;
    }

    if (!trimmed) {
      flushParagraph();
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph();
      blocks.push({ kind: 'hr' });
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      flushParagraph();
      const level = Math.min(6, Math.max(1, headingMatch[1].length)) as 1 | 2 | 3 | 4 | 5 | 6;
      const rawText = headingMatch[2].trim();
      blocks.push({
        kind: 'heading',
        level,
        text: stripInlineMarks(rawText),
        runs: parseInlineMarkdown(rawText),
      });
      continue;
    }

    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flushParagraph();
      const headerStartsWithPipe = trimmed.startsWith('|');
      const rows: string[][] = [parseTableRow(trimmed)];
      i += 1; // skip separator
      while (i + 1 < lines.length) {
        const nextTrimmed = lines[i + 1].trim();
        if (!nextTrimmed || !nextTrimmed.includes('|')) break;
        if (headerStartsWithPipe) {
          if (!nextTrimmed.startsWith('|')) break;
        } else if (/^(?:#{1,6}\s|>\s|[-*+]\s|\d+\.\s|```|~~~)/.test(nextTrimmed)) {
          break;
        }
        i += 1;
        rows.push(parseTableRow(lines[i]));
      }
      blocks.push({ kind: 'table', rows });
      continue;
    }

    const quoteMatch = line.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      flushParagraph();
      const rawText = quoteMatch[1].trim();
      if (rawText) {
        blocks.push({
          kind: 'blockquote',
          text: stripInlineMarks(rawText),
          runs: parseInlineMarkdown(rawText),
        });
      }
      continue;
    }

    const bulletMatch = line.match(/^(\s*)[-*+]\s+(.+)$/);
    if (bulletMatch) {
      flushParagraph();
      const level = Math.min(3, Math.floor(bulletMatch[1].replace(/\t/g, '  ').length / 2));
      const rawText = bulletMatch[2].trim();
      blocks.push({
        kind: 'bullet',
        level,
        text: stripInlineMarks(rawText),
        runs: parseInlineMarkdown(rawText),
      });
      continue;
    }

    const orderedMatch = line.match(/^(\s*)(\d+)[.)]\s+(.+)$/);
    if (orderedMatch) {
      flushParagraph();
      const level = Math.min(3, Math.floor(orderedMatch[1].replace(/\t/g, '  ').length / 2));
      const index = Number.parseInt(orderedMatch[2], 10) || 1;
      const rawText = orderedMatch[3].trim();
      blocks.push({
        kind: 'numbered',
        level,
        index,
        text: stripInlineMarks(rawText),
        runs: parseInlineMarkdown(rawText),
      });
      continue;
    }

    paragraphBuf.push(trimmed);
  }

  flushParagraph();
  return blocks;
}

const PDF_TYPOGRAPHY_MAP: Record<string, string> = {
  '\u2018': "'",
  '\u2019': "'",
  '\u201A': "'",
  '\u201B': "'",
  '\u201C': '"',
  '\u201D': '"',
  '\u201E': '"',
  '\u2013': '-',
  '\u2014': '--',
  '\u2015': '--',
  '\u2026': '...',
  '\u2022': '-',
  '\u00A0': ' ',
  '\u2192': '->',
  '\u2190': '<-',
  '\u21D2': '=>',
  '\u2264': '<=',
  '\u2265': '>=',
  '\u2260': '!=',
  '\u00B7': '-',
};

function isWinAnsiSafeChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  if (code === 0x09 || code === 0x0a || code === 0x0d) return true;
  if (code >= 0x20 && code <= 0x7e) return true;
  if (code >= 0xa0 && code <= 0xff) return true;
  return false;
}

export function sanitizeTextForPdf(text: string): {
  sanitized: string;
  unsupportedCharacters: string[];
} {
  const unsupported = new Set<string>();
  let out = '';

  for (const ch of text) {
    const mapped = PDF_TYPOGRAPHY_MAP[ch];
    if (mapped !== undefined) {
      out += mapped;
      continue;
    }
    if (isWinAnsiSafeChar(ch)) {
      out += ch;
      continue;
    }
    unsupported.add(ch);
    out += '?';
  }

  return {
    sanitized: out,
    unsupportedCharacters: Array.from(unsupported),
  };
}

export function detectUnsupportedPdfCharacters(text: string): string[] {
  return sanitizeTextForPdf(text).unsupportedCharacters;
}

export function buildPdfUnsupportedWarning(chars: string[]): string | null {
  if (chars.length === 0) return null;
  const preview = chars.slice(0, 6).join(' ');
  const suffix = chars.length > 6 ? ` (+${chars.length - 6} more)` : '';
  return `This PDF font could not display some characters (${preview}${suffix}) and replaced them with "?". Download Word (.docx) or Plain text (.txt) to keep every character intact.`;
}

export function buildSectionExportDocument(
  projectName: string,
  record: FinalOutputRecord,
  part: FinalOutputPartKey,
  date: Date | string = new Date()
): ExportDocumentPayload | null {
  const content = sanitizeModelOutput(record[part]);
  if (!content) return null;
  const mode = getFinalOutputMode(record);
  const partLabel = getFinalOutputPartLabels(mode)[part];
  const modelUsed = record.source.models_used[part];
  const metaLines = [
    `Mode: ${FINAL_OUTPUT_MODE_LABELS[mode]}`,
    `Exported: ${formatDownloadDate(date)}`,
    `Status: ${record.part_status[part]}`,
    ...(modelUsed ? [`Written with: ${modelUsed}`] : []),
  ];
  const citedSources = resolveCitedSourcesForExport(record, content);
  const sections = [
    { heading: partLabel, bodyMarkdown: content },
    ...(citedSources.length > 0
      ? [
          {
            heading: 'References',
            bodyMarkdown: citedSources
              .map((s) => {
                const safeTitle =
                  sanitizeModelOutput(s.title).replace(/\s+/g, ' ').trim() || s.domain || 'Source';
                const safeUrl = sanitizeResearchUrl(s.url);
                return safeUrl
                  ? `- [${s.id}] ${safeTitle} (${safeUrl})`
                  : `- [${s.id}] ${safeTitle}`;
              })
              .join('\n'),
          },
        ]
      : []),
  ];
  return {
    title: `${projectName} — ${partLabel} (v${record.version})`,
    metaLines,
    sections,
    baseFilename: `${sanitizeFilenamePart(projectName)}-${getFinalOutputSectionSlug(part, mode)}-v${record.version}`,
  };
}

export function buildFullVersionExportDocument(
  projectName: string,
  record: FinalOutputRecord,
  date: Date | string = new Date()
): ExportDocumentPayload | null {
  const mode = getFinalOutputMode(record);
  const labels = getFinalOutputPartLabels(mode);
  const sections = FINAL_OUTPUT_PART_KEYS.map((key) => ({
    heading: labels[key],
    bodyMarkdown: sanitizeModelOutput(record[key]) || '_Not written for this section yet._',
  }));
  const hasAny = FINAL_OUTPUT_PART_KEYS.some((key) => sanitizeModelOutput(record[key]).length > 0);
  if (!hasAny) return null;

  const modelsSummary = Object.entries(record.source.models_used)
    .map(([k, v]) => `${labels[k as FinalOutputPartKey] ?? k}: ${v}`)
    .join('; ');
  const metaLines = [
    `Mode: ${FINAL_OUTPUT_MODE_LABELS[mode]}`,
    `Status: ${record.status}`,
    `Run end reason: ${(record.source.end_reason ?? 'ended').replace(/_/g, ' ')}`,
    `Rounds: ${record.source.rounds}`,
    `Exported: ${formatDownloadDate(date)}`,
    ...(modelsSummary ? [`Written with: ${modelsSummary}`] : []),
  ];

  return {
    title: `${projectName} — Final plan (v${record.version})`,
    metaLines,
    sections,
    baseFilename: `${sanitizeFilenamePart(projectName)}-final-plan-v${record.version}`,
  };
}

function getAllPayloadText(payload: ExportDocumentPayload): string {
  return [
    payload.title,
    ...payload.metaLines,
    ...payload.sections.flatMap((s) => [s.heading, s.bodyMarkdown]),
  ].join('\n');
}

export async function generateDocxExport(
  payload: ExportDocumentPayload
): Promise<BinaryExportResult> {
  const docx = await import('docx');
  const {
    AlignmentType,
    Document,
    HeadingLevel,
    Packer,
    Paragraph,
    TextRun,
    BorderStyle,
  } = docx;

  const headingLevelFor = (level: number) => {
    switch (level) {
      case 1:
        return HeadingLevel.HEADING_1;
      case 2:
        return HeadingLevel.HEADING_2;
      case 3:
        return HeadingLevel.HEADING_3;
      case 4:
        return HeadingLevel.HEADING_4;
      default:
        return HeadingLevel.HEADING_5;
    }
  };

  const toTextRuns = (runs: InlineTextRun[], baseOptions: { size?: number; color?: string; bold?: boolean; italics?: boolean } = {}) =>
    runs.map(
      (r) =>
        new TextRun({
          text: r.text,
          bold: r.bold || baseOptions.bold,
          italics: r.italic || baseOptions.italics,
          font: r.code ? 'Courier New' : 'Calibri',
          size: baseOptions.size ?? 22,
          ...(baseOptions.color ? { color: baseOptions.color } : {}),
        })
    );

  const children: InstanceType<typeof Paragraph>[] = [
    new Paragraph({
      heading: HeadingLevel.TITLE,
      spacing: { after: 120 },
      children: [new TextRun({ text: payload.title, bold: true, font: 'Calibri', size: 36 })],
    }),
  ];

  for (const meta of payload.metaLines) {
    children.push(
      new Paragraph({
        spacing: { after: 40 },
        children: [new TextRun({ text: meta, color: '555555', font: 'Calibri', size: 19 })],
      })
    );
  }

  for (let sIdx = 0; sIdx < payload.sections.length; sIdx += 1) {
    const section = payload.sections[sIdx];
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        spacing: { before: sIdx === 0 ? 240 : 320, after: 120 },
        border: {
          bottom: { color: 'CBD5E1', space: 4, style: BorderStyle.SINGLE, size: 6 },
        },
        children: [new TextRun({ text: section.heading, bold: true, font: 'Calibri', size: 28 })],
      })
    );

    const blocks = parseMarkdownToBlocks(section.bodyMarkdown);
    for (const block of blocks) {
      if (block.kind === 'heading') {
        const mappedLevel = Math.min(5, block.level + 1);
        children.push(
          new Paragraph({
            heading: headingLevelFor(mappedLevel),
            spacing: { before: 180, after: 80 },
            children: toTextRuns(block.runs, {
              bold: true,
              size: Math.max(22, 30 - mappedLevel * 2),
            }),
          })
        );
      } else if (block.kind === 'paragraph') {
        children.push(
          new Paragraph({
            spacing: { after: 110 },
            alignment: AlignmentType.LEFT,
            children: toTextRuns(block.runs),
          })
        );
      } else if (block.kind === 'bullet') {
        children.push(
          new Paragraph({
            bullet: { level: block.level },
            spacing: { after: 60 },
            children: toTextRuns(block.runs),
          })
        );
      } else if (block.kind === 'numbered') {
        children.push(
          new Paragraph({
            indent: { left: 360 + block.level * 240, hanging: 240 },
            spacing: { after: 60 },
            children: [
              new TextRun({ text: `${block.index}. `, bold: true, font: 'Calibri', size: 22 }),
              ...toTextRuns(block.runs),
            ],
          })
        );
      } else if (block.kind === 'blockquote') {
        children.push(
          new Paragraph({
            indent: { left: 360 },
            spacing: { before: 60, after: 100 },
            border: {
              left: { color: '64748B', space: 8, style: BorderStyle.SINGLE, size: 12 },
            },
            children: toTextRuns(block.runs, { italics: true, color: '334155', size: 21 }),
          })
        );
      } else if (block.kind === 'code') {
        for (const cLine of block.text.split('\n')) {
          children.push(
            new Paragraph({
              spacing: { after: 30 },
              indent: { left: 240 },
              children: [
                new TextRun({
                  text: cLine || ' ',
                  font: 'Courier New',
                  size: 19,
                }),
              ],
            })
          );
        }
      } else if (block.kind === 'table') {
        for (let rIdx = 0; rIdx < block.rows.length; rIdx += 1) {
          children.push(
            new Paragraph({
              spacing: { after: 50 },
              indent: { left: 180 },
              children: [
                new TextRun({
                  text: block.rows[rIdx].join('  |  '),
                  bold: rIdx === 0,
                  font: 'Calibri',
                  size: 20,
                }),
              ],
            })
          );
        }
      } else if (block.kind === 'hr') {
        children.push(
          new Paragraph({
            spacing: { before: 120, after: 120 },
            border: {
              bottom: { color: 'CBD5E1', space: 4, style: BorderStyle.SINGLE, size: 4 },
            },
            children: [],
          })
        );
      }
    }
  }

  const doc = new Document({
    title: payload.title,
    creator: 'Conclave',
    sections: [{ properties: {}, children }],
  });

  const mimeType =
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  let bytes: Uint8Array;
  let blob: Blob;
  if (typeof window !== 'undefined' && typeof Packer.toBlob === 'function') {
    blob = await Packer.toBlob(doc);
    bytes = new Uint8Array(await blob.arrayBuffer());
  } else {
    const rawBuffer = await Packer.toBuffer(doc);
    const copy = new Uint8Array(rawBuffer.byteLength);
    copy.set(new Uint8Array(rawBuffer));
    bytes = copy;
    blob = new Blob([copy.buffer], { type: mimeType });
  }

  return {
    bytes,
    blob,
    filename: `${payload.baseFilename}.docx`,
    mimeType,
    warning: null,
    unsupportedCharacters: [],
  };
}

export async function generatePdfExport(
  payload: ExportDocumentPayload
): Promise<BinaryExportResult> {
  const { jsPDF } = await import('jspdf');
  const allText = getAllPayloadText(payload);
  const unsupportedCharacters = detectUnsupportedPdfCharacters(allText);
  const warning = buildPdfUnsupportedWarning(unsupportedCharacters);

  const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 48;
  const marginTop = 52;
  const marginBottom = 52;
  const contentWidth = pageWidth - marginX * 2;
  let y = marginTop;

  const ensureSpace = (heightNeeded: number) => {
    if (y + heightNeeded > pageHeight - marginBottom) {
      doc.addPage();
      y = marginTop;
    }
  };

  const writeWrapped = (
    rawText: string,
    opts: {
      fontSize?: number;
      lineHeight?: number;
      bold?: boolean;
      italic?: boolean;
      indentX?: number;
      spaceAfter?: number;
      color?: [number, number, number];
      prefix?: string;
    } = {}
  ) => {
    const fontSize = opts.fontSize ?? 10.5;
    const lineHeight = opts.lineHeight ?? fontSize * 1.42;
    const indentX = opts.indentX ?? 0;
    const safeText = sanitizeTextForPdf(rawText).sanitized;
    const safePrefix = opts.prefix ? sanitizeTextForPdf(opts.prefix).sanitized : '';

    doc.setFont('helvetica', opts.bold ? 'bold' : opts.italic ? 'italic' : 'normal');
    doc.setFontSize(fontSize);
    const [r, g, b] = opts.color ?? [28, 36, 48];
    doc.setTextColor(r, g, b);

    const maxWidth = Math.max(80, contentWidth - indentX);
    const fullLine = safePrefix ? `${safePrefix}${safeText}` : safeText;
    const wrapped = doc.splitTextToSize(fullLine, maxWidth) as string[];
    for (const wLine of wrapped) {
      ensureSpace(lineHeight);
      doc.text(wLine, marginX + indentX, y);
      y += lineHeight;
    }
    if (opts.spaceAfter) {
      y += opts.spaceAfter;
    }
  };

  // Document title
  writeWrapped(payload.title, {
    fontSize: 18,
    bold: true,
    lineHeight: 23,
    spaceAfter: 6,
    color: [15, 23, 42],
  });

  // Metadata lines
  for (const meta of payload.metaLines) {
    writeWrapped(meta, {
      fontSize: 9,
      lineHeight: 13,
      color: [82, 96, 115],
    });
  }
  y += 10;

  if (warning) {
    writeWrapped(`Note: ${warning}`, {
      fontSize: 8.5,
      italic: true,
      lineHeight: 12,
      spaceAfter: 8,
      color: [146, 64, 14],
    });
  }

  for (let sIdx = 0; sIdx < payload.sections.length; sIdx += 1) {
    const section = payload.sections[sIdx];
    ensureSpace(34);
    if (sIdx > 0) y += 8;
    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.75);
    doc.line(marginX, y, pageWidth - marginX, y);
    y += 18;

    writeWrapped(section.heading, {
      fontSize: 14,
      bold: true,
      lineHeight: 19,
      spaceAfter: 6,
      color: [15, 23, 42],
    });

    const blocks = parseMarkdownToBlocks(section.bodyMarkdown);
    for (const block of blocks) {
      if (block.kind === 'heading') {
        const size = block.level <= 2 ? 12 : block.level === 3 ? 11 : 10.5;
        y += 4;
        writeWrapped(block.text, {
          fontSize: size,
          bold: true,
          lineHeight: size * 1.4,
          spaceAfter: 4,
          color: [30, 41, 59],
        });
      } else if (block.kind === 'paragraph') {
        writeWrapped(block.text, {
          fontSize: 10,
          lineHeight: 14.5,
          spaceAfter: 6,
        });
      } else if (block.kind === 'bullet') {
        writeWrapped(block.text, {
          fontSize: 10,
          lineHeight: 14,
          indentX: 14 + block.level * 14,
          prefix: '- ',
          spaceAfter: 3,
        });
      } else if (block.kind === 'numbered') {
        writeWrapped(block.text, {
          fontSize: 10,
          lineHeight: 14,
          indentX: 14 + block.level * 14,
          prefix: `${block.index}. `,
          spaceAfter: 3,
        });
      } else if (block.kind === 'blockquote') {
        writeWrapped(block.text, {
          fontSize: 9.5,
          italic: true,
          lineHeight: 13.5,
          indentX: 16,
          spaceAfter: 6,
          color: [51, 65, 85],
        });
      } else if (block.kind === 'code') {
        for (const cLine of block.text.split('\n')) {
          writeWrapped(cLine || ' ', {
            fontSize: 9,
            lineHeight: 12.5,
            indentX: 14,
            spaceAfter: 2,
          });
        }
        y += 4;
      } else if (block.kind === 'table') {
        for (let rIdx = 0; rIdx < block.rows.length; rIdx += 1) {
          writeWrapped(block.rows[rIdx].join(' | '), {
            fontSize: 9,
            bold: rIdx === 0,
            lineHeight: 12.5,
            indentX: 8,
            spaceAfter: rIdx === block.rows.length - 1 ? 6 : 2,
          });
        }
      } else if (block.kind === 'hr') {
        ensureSpace(12);
        doc.setDrawColor(203, 213, 225);
        doc.setLineWidth(0.5);
        doc.line(marginX, y + 4, pageWidth - marginX, y + 4);
        y += 12;
      }
    }
  }

  const arrayBuffer = doc.output('arraybuffer');
  const bytes = new Uint8Array(arrayBuffer);
  const mimeType = 'application/pdf';
  const blob = new Blob([bytes], { type: mimeType });

  return {
    bytes,
    blob,
    filename: `${payload.baseFilename}.pdf`,
    mimeType,
    warning,
    unsupportedCharacters,
  };
}
