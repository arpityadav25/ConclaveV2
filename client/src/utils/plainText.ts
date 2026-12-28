import { sanitizeModelOutput } from '../engine/untrusted';

const WINDOWS_RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

/**
 * Normalizes line endings to LF and removes any UTF-8 BOM.
 */
export function normalizeLineEndings(input: string): string {
  return input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/**
 * Sanitizes a single segment of a download filename for Windows, macOS, Linux, and mobile OSes.
 * Preserves Unicode letters/digits and readable casing while stripping forbidden characters.
 */
export function sanitizeDownloadSegment(value: string, fallback = 'file'): string {
  const normalized = value
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/[<>:"/\\|?*]+/g, '-')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .slice(0, 60)
    .replace(/^[-_.]+|[-_.]+$/g, '');

  const candidate = normalized || fallback;
  const baseWithoutExt = candidate.split('.')[0].toLowerCase();
  if (WINDOWS_RESERVED_NAMES.has(baseWithoutExt)) {
    return `${candidate}-file`;
  }
  return candidate;
}

/**
 * Formats a Date or YYYY-MM-DD string into YYYY-MM-DD.
 */
export function formatDownloadDate(date: Date | string = new Date()): string {
  if (typeof date === 'string') {
    const trimmed = date.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString().slice(0, 10);
    }
    return new Date().toISOString().slice(0, 10);
  }
  if (Number.isNaN(date.getTime())) {
    return new Date().toISOString().slice(0, 10);
  }
  return date.toISOString().slice(0, 10);
}

/**
 * Builds an OS-safe plain-text filename:
 * "<Project-Name>_<content-type>_<YYYY-MM-DD>.txt"
 */
export function buildTextDownloadFilename(
  projectName: string,
  contentType: string,
  date: Date | string = new Date()
): string {
  const safeProject = sanitizeDownloadSegment(projectName, 'project');
  const safeType = sanitizeDownloadSegment(contentType.toLowerCase(), 'export');
  const safeDate = formatDownloadDate(date);
  return `${safeProject}_${safeType}_${safeDate}.txt`;
}

/**
 * Converts inline Markdown (code spans, images, links, bold, italic, strikethrough)
 * to clean plain text without corrupting URLs or snake_case identifiers.
 */
export function convertInlineMarkdown(input: string, options: { uppercaseText?: boolean } = {}): string {
  if (!input) return '';

  // Protect inline code spans first so emphasis/link markers inside code are untouched.
  const codeSpans: string[] = [];
  let text = input.replace(/(`+)([^`\n]*?)\1/g, (_match, _ticks: string, code: string) => {
    const idx = codeSpans.length;
    codeSpans.push(code);
    return `\u0000CODE${idx}\u0000`;
  });

  // Protect link/image URLs so emphasis/case transforms do not alter URLs.
  const urls: string[] = [];
  const stashUrl = (url: string): string => {
    const idx = urls.length;
    urls.push(url.trim());
    return `\u0000URL${idx}\u0000`;
  };

  // Images: ![alt](url) -> alt (url) or url (supports balanced parens in URLs)
  text = text.replace(
    /!\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))+(?:\s+"[^"]*")?)\)/g,
    (_m, alt: string, rawUrl: string) => {
      const url = rawUrl.replace(/\s+"[^"]*"$/, '').trim();
      const token = stashUrl(url);
      const cleanAlt = alt.trim();
      return cleanAlt ? `${cleanAlt} (${token})` : token;
    }
  );

  // Links: [text](url) -> text (url) or url (supports balanced parens in URLs)
  text = text.replace(
    /\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+(?:\s+"[^"]*")?)\)/g,
    (_m, label: string, rawUrl: string) => {
      const url = rawUrl.replace(/\s+"[^"]*"$/, '').trim();
      const cleanLabel = label.trim();
      const token = stashUrl(url);
      if (!cleanLabel || cleanLabel === url) return token;
      return `${cleanLabel} (${token})`;
    }
  );

  // Bold + italic, bold, strikethrough, italic (avoid mangling snake_case identifiers)
  text = text.replace(/\*\*\*([^*\n]+?)\*\*\*/g, '$1');
  text = text.replace(/___([^_\n]+?)___/g, '$1');
  text = text.replace(/\*\*([^*\n]+?)\*\*/g, '$1');
  text = text.replace(/(^|[^\p{L}\p{N}])__([^_\n]+?)__(?=$|[^\p{L}\p{N}])/gu, '$1$2');
  text = text.replace(/~~([^~\n]+?)~~/g, '$1');
  text = text.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '$1');
  text = text.replace(/(^|[^\p{L}\p{N}])_([^_\n]+?)_(?=$|[^\p{L}\p{N}])/gu, '$1$2');

  if (options.uppercaseText) {
    text = text.toUpperCase();
  }

  // Restore protected URLs and inline code spans in original case.
  text = text.replace(/\u0000URL(\d+)\u0000/g, (_m, idxStr: string) => urls[Number(idxStr)] ?? '');
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, idxStr: string) => codeSpans[Number(idxStr)] ?? '');

  // Decode common HTML entities produced by Markdown text.
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function renderPlainTextTable(headers: string[], rows: string[][]): string[] {
  const colCount = Math.max(
    headers.length,
    ...rows.map((r) => r.length),
    0
  );
  if (colCount === 0) return [];

  const normHeaders = Array.from({ length: colCount }, (_, i) =>
    convertInlineMarkdown(headers[i] ?? '')
  );
  const normRows = rows.map((r) =>
    Array.from({ length: colCount }, (_, i) => convertInlineMarkdown(r[i] ?? ''))
  );

  const widths = normHeaders.map((h, i) =>
    Math.max(h.length, ...normRows.map((r) => r[i].length), 1)
  );
  const totalWidth = widths.reduce((sum, w) => sum + w, 0) + Math.max(0, colCount - 1) * 3;

  if (totalWidth <= 96) {
    const formatRow = (cells: string[]) =>
      cells.map((cell, i) => cell.padEnd(widths[i], ' ')).join(' | ').trimEnd();
    const divider = widths.map((w) => '-'.repeat(w)).join('-+-');
    return [formatRow(normHeaders), divider, ...normRows.map(formatRow)];
  }

  // Wide tables read much more cleanly as "Label: value" entries, especially on mobile.
  const out: string[] = [];
  for (let rIdx = 0; rIdx < normRows.length; rIdx += 1) {
    const row = normRows[rIdx];
    const parts: string[] = [];
    for (let cIdx = 0; cIdx < colCount; cIdx += 1) {
      const label = normHeaders[cIdx] || `Column ${cIdx + 1}`;
      const value = row[cIdx];
      if (!value && !normHeaders[cIdx]) continue;
      parts.push(`${label}: ${value || '-'}`);
    }
    if (parts.length > 0) {
      out.push(...parts);
      if (rIdx < normRows.length - 1) {
        out.push('');
      }
    }
  }
  return out;
}

function isHorizontalRule(line: string): boolean {
  return /^\s{0,3}(?:(\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$/.test(line);
}

/**
 * Formats an already-normalized heading string with === (H1) or --- (H2) underlines.
 */
export function formatPlainTextHeading(title: string, level: 1 | 2 | 3 = 1): string {
  const clean = title.trim();
  if (!clean) return '';
  if (level === 1) {
    return `${clean}\n${'='.repeat(Math.min(Math.max(clean.length, 3), 80))}`;
  }
  if (level === 2) {
    return `${clean}\n${'-'.repeat(Math.min(Math.max(clean.length, 3), 80))}`;
  }
  return clean;
}

function formatHeadingBlock(level: number, rawTitle: string): string[] {
  const title = convertInlineMarkdown(rawTitle.trim(), { uppercaseText: true });
  if (!title) return [];
  return formatPlainTextHeading(title, level <= 1 ? 1 : level === 2 ? 2 : 3).split('\n');
}

/**
 * Converts Markdown into clean, human-readable UTF-8 plain text.
 * - Headings become UPPERCASE lines (with === / --- underlines for H1/H2)
 * - Bold, italic, strikethrough, and inline code markers are removed
 * - Links and images become "text (url)"
 * - Unordered bullets become "- ", ordered lists keep numbering, nesting is preserved
 * - Pipe tables become aligned columns or "Label: value" blocks when wide
 * - Blockquotes are indented
 * - Fenced code blocks are preserved verbatim and indented by 4 spaces
 */
export function markdownToPlainText(markdown: string): string {
  const sanitized = sanitizeModelOutput(markdown);
  const normalized = normalizeLineEndings(sanitized);
  if (!normalized.trim()) return '';

  const lines = normalized.split('\n');
  const out: string[] = [];

  let i = 0;
  let inCodeFence = false;
  let codeFenceMarker = '';

  const pushBlankIfNeeded = () => {
    if (out.length > 0 && out[out.length - 1] !== '') {
      out.push('');
    }
  };

  while (i < lines.length) {
    const rawLine = lines[i];

    // Inside a fenced code block: preserve verbatim and indent by 4 spaces.
    if (inCodeFence) {
      const closeRe = new RegExp(`^\\s{0,3}${codeFenceMarker[0]}{${codeFenceMarker.length},}\\s*$`);
      if (closeRe.test(rawLine)) {
        inCodeFence = false;
        codeFenceMarker = '';
        pushBlankIfNeeded();
      } else {
        out.push(rawLine.length > 0 ? `    ${rawLine}` : '');
      }
      i += 1;
      continue;
    }

    // Opening fenced code block (``` or ~~~)
    const fenceMatch = rawLine.match(/^\s{0,3}(`{3,}|~{3,})([^\n]*)$/);
    if (fenceMatch) {
      pushBlankIfNeeded();
      inCodeFence = true;
      codeFenceMarker = fenceMatch[1];
      i += 1;
      continue;
    }

    // Blank line
    if (!rawLine.trim()) {
      pushBlankIfNeeded();
      i += 1;
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(rawLine)) {
      pushBlankIfNeeded();
      out.push('----------------------------------------');
      out.push('');
      i += 1;
      continue;
    }

    // ATX Heading (# .. ######)
    const headingMatch = rawLine.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (headingMatch) {
      pushBlankIfNeeded();
      out.push(...formatHeadingBlock(headingMatch[1].length, headingMatch[2]));
      out.push('');
      i += 1;
      continue;
    }

    // Setext heading (title line followed by === or ---)
    if (
      i + 1 < lines.length &&
      /^\s{0,3}(=+|-+)\s*$/.test(lines[i + 1]) &&
      !rawLine.trim().startsWith('|') &&
      !/^\s*[-*+]\s+/.test(rawLine) &&
      !/^\s*\d+\.\s+/.test(rawLine)
    ) {
      const level = lines[i + 1].trim().startsWith('=') ? 1 : 2;
      pushBlankIfNeeded();
      out.push(...formatHeadingBlock(level, rawLine));
      out.push('');
      i += 2;
      continue;
    }

    // Pipe table (header + separator + 0+ data rows)
    if (
      rawLine.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = splitTableRow(rawLine);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      pushBlankIfNeeded();
      out.push(...renderPlainTextTable(headers, rows));
      out.push('');
      continue;
    }

    // Blockquote (> ...)
    const quoteMatch = rawLine.match(/^(\s*(?:>\s?)+)(.*)$/);
    if (quoteMatch) {
      const depth = (quoteMatch[1].match(/>/g) ?? []).length;
      const indent = '    '.repeat(depth);
      const content = quoteMatch[2].trim();
      out.push(content ? `${indent}${convertInlineMarkdown(content)}` : '');
      i += 1;
      continue;
    }

    // Unordered list item (-, *, +) with nesting & optional task checkbox
    const unorderedMatch = rawLine.match(/^([ \t]*)([-*+])\s+(.*)$/);
    if (unorderedMatch) {
      const expandedIndent = unorderedMatch[1].replace(/\t/g, '  ');
      const level = Math.floor(expandedIndent.length / 2);
      const indent = '  '.repeat(level);
      let body = unorderedMatch[3];
      const taskMatch = body.match(/^\[([ xX])\]\s+(.*)$/);
      if (taskMatch) {
        const mark = taskMatch[1].toLowerCase() === 'x' ? '[x]' : '[ ]';
        body = `${mark} ${taskMatch[2]}`;
      }
      out.push(`${indent}- ${convertInlineMarkdown(body.trimEnd())}`);
      i += 1;
      continue;
    }

    // Ordered list item (1., 2., ...) with nesting
    const orderedMatch = rawLine.match(/^([ \t]*)(\d+)[.)]\s+(.*)$/);
    if (orderedMatch) {
      const expandedIndent = orderedMatch[1].replace(/\t/g, '  ');
      const level = Math.floor(expandedIndent.length / 2);
      const indent = '  '.repeat(level);
      out.push(`${indent}${orderedMatch[2]}. ${convertInlineMarkdown(orderedMatch[3].trimEnd())}`);
      i += 1;
      continue;
    }

    // Regular paragraph line
    out.push(convertInlineMarkdown(rawLine.trimEnd()));
    i += 1;
  }

  // Collapse extra trailing blank lines and normalize to single LF ending.
  while (out.length > 0 && out[out.length - 1] === '') {
    out.pop();
  }
  return out.length > 0 ? `${out.join('\n')}\n` : '';
}
