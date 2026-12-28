import React from 'react';
import { sanitizeModelOutput } from '@/engine/untrusted';

export type SafeInlineNode =
  | { type: 'text'; text: string }
  | { type: 'bold'; children: SafeInlineNode[] }
  | { type: 'italic'; children: SafeInlineNode[] }
  | { type: 'boldItalic'; children: SafeInlineNode[] }
  | { type: 'strike'; children: SafeInlineNode[] }
  | { type: 'code'; text: string }
  | { type: 'link'; label: string; href: string };

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/**
 * Validates that a Markdown link URL uses only safe web/mail protocols.
 * Rejects javascript:, data:, vbscript:, file:, and malformed/obfuscated schemes.
 */
export function getSafeLinkUrl(rawUrl: string): string | null {
  const cleaned = rawUrl.replace(/[\u0000-\u0020\u007f]+/g, '').trim();
  if (!cleaned) return null;

  // Reject scheme-relative URLs or fragments disguised with colons
  if (cleaned.startsWith('//')) return null;

  try {
    const parsed = new URL(cleaned);
    if (!ALLOWED_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[\p{L}\p{N}]/u.test(ch));
}

function findBalancedClosingParen(input: string, openIdx: number): number {
  let depth = 0;
  for (let idx = openIdx; idx < input.length; idx += 1) {
    const ch = input[idx];
    if (ch === '\\' && idx + 1 < input.length) {
      idx += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return idx;
    }
  }
  return -1;
}

/**
 * Parses a single line of Markdown into safe AST nodes without HTML interpretation.
 */
export function parseSafeInlineMarkdown(input: string, depth = 0): SafeInlineNode[] {
  if (!input) return [];
  if (depth > 4) return [{ type: 'text', text: input }];

  const nodes: SafeInlineNode[] = [];
  let textBuf = '';

  const flushText = () => {
    if (textBuf) {
      nodes.push({ type: 'text', text: textBuf });
      textBuf = '';
    }
  };

  let i = 0;
  while (i < input.length) {
    const ch = input[i];

    // Escaped punctuation (e.g. \*, \[, \`)
    if (ch === '\\' && i + 1 < input.length && /[\\`*_{}[\]()#+\-.!~]/.test(input[i + 1])) {
      textBuf += input[i + 1];
      i += 2;
      continue;
    }

    // Inline code span: `...` or ``...``
    if (ch === '`') {
      let tickLen = 1;
      while (input[i + tickLen] === '`') tickLen += 1;
      const ticks = '`'.repeat(tickLen);
      const closeIdx = input.indexOf(ticks, i + tickLen);
      if (closeIdx !== -1) {
        flushText();
        const code = input.slice(i + tickLen, closeIdx);
        nodes.push({ type: 'code', text: code });
        i = closeIdx + tickLen;
        continue;
      }
    }

    // Markdown link: [label](url) or [label](url "title")
    if (ch === '[') {
      const closeBracket = input.indexOf(']', i + 1);
      if (closeBracket !== -1 && input[closeBracket + 1] === '(') {
        const closeParen = findBalancedClosingParen(input, closeBracket + 1);
        if (closeParen !== -1) {
          const label = input.slice(i + 1, closeBracket).trim();
          const rawTarget = input.slice(closeBracket + 2, closeParen).trim();
          const urlPart = rawTarget
            .replace(/^<([^>]+)>$/, '$1')
            .replace(/\s+"[^"]*"$/, '')
            .trim();
          const safeHref = getSafeLinkUrl(urlPart);
          flushText();
          if (safeHref) {
            nodes.push({ type: 'link', label: label || safeHref, href: safeHref });
          } else {
            // Strip unsafe href (e.g. javascript:, data:) and render plain label text only
            nodes.push({ type: 'text', text: label || urlPart });
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Strikethrough: ~~text~~
    if (input.startsWith('~~', i)) {
      const closeIdx = input.indexOf('~~', i + 2);
      if (closeIdx > i + 2) {
        flushText();
        nodes.push({
          type: 'strike',
          children: parseSafeInlineMarkdown(input.slice(i + 2, closeIdx), depth + 1),
        });
        i = closeIdx + 2;
        continue;
      }
    }

    // Bold + italic: ***text*** or ___text___
    if (input.startsWith('***', i) || input.startsWith('___', i)) {
      const marker = input.slice(i, i + 3);
      const closeIdx = input.indexOf(marker, i + 3);
      const boundaryOk =
        marker === '***' || (!isWordChar(input[i - 1]) && !isWordChar(input[closeIdx + 3]));
      if (closeIdx > i + 3 && boundaryOk) {
        flushText();
        nodes.push({
          type: 'boldItalic',
          children: parseSafeInlineMarkdown(input.slice(i + 3, closeIdx), depth + 1),
        });
        i = closeIdx + 3;
        continue;
      }
    }

    // Bold: **text** or __text__
    if (input.startsWith('**', i) || input.startsWith('__', i)) {
      const marker = input.slice(i, i + 2);
      if (marker === '**' || !isWordChar(input[i - 1])) {
        let searchFrom = i + 2;
        let closeIdx = -1;
        while (searchFrom < input.length) {
          const candidate = input.indexOf(marker, searchFrom);
          if (candidate === -1) break;
          // Ensure matching closing ** is not inside ***
          if (marker === '**' || !isWordChar(input[candidate + 2])) {
            closeIdx = candidate;
            break;
          }
          searchFrom = candidate + 2;
        }
        if (closeIdx > i + 2) {
          const inner = input.slice(i + 2, closeIdx);
          if (inner.trim().length > 0) {
            flushText();
            nodes.push({
              type: 'bold',
              children: parseSafeInlineMarkdown(inner, depth + 1),
            });
            i = closeIdx + 2;
            continue;
          }
        }
      }
    }

    // Italic: *text* or _text_
    if ((ch === '*' || ch === '_') && input[i + 1] !== ch) {
      if (ch === '*' || !isWordChar(input[i - 1])) {
        let searchFrom = i + 1;
        let closeIdx = -1;
        while (searchFrom < input.length) {
          const candidate = input.indexOf(ch, searchFrom);
          if (candidate === -1) break;
          if (input[candidate - 1] === '\\') {
            searchFrom = candidate + 1;
            continue;
          }
          if (ch === '_' && isWordChar(input[candidate + 1])) {
            searchFrom = candidate + 1;
            continue;
          }
          closeIdx = candidate;
          break;
        }
        if (closeIdx > i + 1) {
          const inner = input.slice(i + 1, closeIdx);
          if (inner.trim().length > 0 && !inner.startsWith(' ') && !inner.endsWith(' ')) {
            flushText();
            nodes.push({
              type: 'italic',
              children: parseSafeInlineMarkdown(inner, depth + 1),
            });
            i = closeIdx + 1;
            continue;
          }
        }
      }
    }

    textBuf += ch;
    i += 1;
  }

  flushText();
  return nodes;
}

function renderInlineNodes(nodes: SafeInlineNode[], keyPrefix: string): React.ReactNode {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case 'text':
        return <React.Fragment key={key}>{node.text}</React.Fragment>;
      case 'code':
        return (
          <code
            key={key}
            className="glass-inset rounded px-1.5 py-0.5 font-mono text-[0.88em] ui-text"
          >
            {node.text}
          </code>
        );
      case 'bold':
        return (
          <strong key={key} className="font-semibold ui-text">
            {renderInlineNodes(node.children, key)}
          </strong>
        );
      case 'italic':
        return (
          <em key={key} className="italic">
            {renderInlineNodes(node.children, key)}
          </em>
        );
      case 'boldItalic':
        return (
          <strong key={key} className="font-semibold italic ui-text">
            {renderInlineNodes(node.children, key)}
          </strong>
        );
      case 'strike':
        return (
          <del key={key} className="line-through opacity-80">
            {renderInlineNodes(node.children, key)}
          </del>
        );
      case 'link':
        return (
          <a
            key={key}
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
            className="ui-text-accent underline decoration-current/60 underline-offset-2 hover:decoration-current"
          >
            {node.label}
          </a>
        );
    }
  });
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

function isHorizontalRule(line: string): boolean {
  return /^\s{0,3}(?:(\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$/.test(line);
}

type SafeBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'blockquote'; lines: string[] }
  | { kind: 'ul'; items: Array<{ text: string; checked?: boolean }> }
  | { kind: 'ol'; start: number; items: string[] }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'hr' };

function parseSafeBlocks(markdown: string): SafeBlock[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: SafeBlock[] = [];
  let paragraphBuf: string[] = [];

  const flushParagraph = () => {
    if (paragraphBuf.length === 0) return;
    blocks.push({ kind: 'paragraph', lines: paragraphBuf });
    paragraphBuf = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      flushParagraph();
      const markerChar = fenceMatch[1][0];
      const markerLen = fenceMatch[1].length;
      const lang = fenceMatch[2].trim();
      const closeRe = new RegExp(`^\\s{0,3}${markerChar}{${markerLen},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing fence
      blocks.push({ kind: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      i += 1;
      continue;
    }

    if (isHorizontalRule(line)) {
      flushParagraph();
      blocks.push({ kind: 'hr' });
      i += 1;
      continue;
    }

    // ATX heading (CommonMark: optional closing hashes require preceding whitespace)
    const headingMatch = line.match(/^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/);
    if (headingMatch) {
      flushParagraph();
      const level = Math.min(6, Math.max(1, headingMatch[1].length)) as 1 | 2 | 3 | 4 | 5 | 6;
      const headingText = headingMatch[2].trim();
      blocks.push({ kind: 'heading', level, text: /^#+$/.test(headingText) ? '' : headingText });
      i += 1;
      continue;
    }

    // Setext heading
    if (
      i + 1 < lines.length &&
      /^\s{0,3}(=+|-+)\s*$/.test(lines[i + 1]) &&
      !line.trim().startsWith('|') &&
      !/^\s*[-*+]\s+/.test(line) &&
      !/^\s*\d+[.)]\s+/.test(line)
    ) {
      flushParagraph();
      const level: 1 | 2 = lines[i + 1].trim().startsWith('=') ? 1 : 2;
      blocks.push({ kind: 'heading', level, text: line.trim() });
      i += 2;
      continue;
    }

    // Pipe table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      flushParagraph();
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      blocks.push({ kind: 'table', headers, rows });
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      flushParagraph();
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*(?:>\s?)+/, '').trim());
        i += 1;
      }
      blocks.push({ kind: 'blockquote', lines: quoteLines });
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      flushParagraph();
      const items: Array<{ text: string; checked?: boolean }> = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const rawBody = lines[i].replace(/^\s*[-*+]\s+/, '').trimEnd();
        const taskMatch = rawBody.match(/^\[([ xX])\]\s+(.*)$/);
        if (taskMatch) {
          items.push({ text: taskMatch[2], checked: taskMatch[1].toLowerCase() === 'x' });
        } else {
          items.push({ text: rawBody });
        }
        i += 1;
      }
      blocks.push({ kind: 'ul', items });
      continue;
    }

    // Ordered list
    const firstOrdered = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (firstOrdered) {
      flushParagraph();
      const start = Number.parseInt(firstOrdered[1], 10) || 1;
      const items: string[] = [firstOrdered[2].trimEnd()];
      i += 1;
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, '').trimEnd());
        i += 1;
      }
      blocks.push({ kind: 'ol', start, items });
      continue;
    }

    paragraphBuf.push(line.trimEnd());
    i += 1;
  }

  flushParagraph();
  return blocks;
}

export interface MarkdownContentProps {
  text: string;
  className?: string;
  inline?: boolean;
}

/**
 * Safely sanitizes model scaffolding and renders Markdown using pure React JSX
 * elements only (never dangerouslySetInnerHTML, no raw HTML tags, and only
 * http/https/mailto links).
 */
export const MarkdownContent = React.memo(function MarkdownContent({
  text,
  className = '',
  inline = false,
}: MarkdownContentProps) {
  const clean = sanitizeModelOutput(text);
  if (!clean) return null;

  if (inline) {
    return (
      <span className={`md-content break-words ${className}`.trim()}>
        {renderInlineNodes(parseSafeInlineMarkdown(clean), 'inl')}
      </span>
    );
  }

  const blocks = parseSafeBlocks(clean);

  return (
    <div className={`md-content space-y-2.5 break-words ${className}`.trim()}>
      {blocks.map((block, bIdx) => {
        const key = `blk-${bIdx}`;
        switch (block.kind) {
          case 'heading': {
            const Tag = (`h${block.level}`) as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
            const sizeClass =
              block.level === 1
                ? 'text-base font-semibold'
                : block.level === 2
                  ? 'text-[15px] font-semibold'
                  : 'text-sm font-semibold';
            return (
              <Tag
                key={key}
                className={`md-heading ui-text pt-1 ${sizeClass}`}
              >
                {renderInlineNodes(parseSafeInlineMarkdown(block.text), key)}
              </Tag>
            );
          }
          case 'paragraph':
            return (
              <p key={key} className="leading-relaxed">
                {block.lines.map((line, lIdx) => (
                  <React.Fragment key={`${key}-l-${lIdx}`}>
                    {lIdx > 0 && <br />}
                    {renderInlineNodes(parseSafeInlineMarkdown(line), `${key}-l-${lIdx}`)}
                  </React.Fragment>
                ))}
              </p>
            );
          case 'code':
            return (
              <pre
                key={key}
                className="glass-inset ui-text overflow-x-auto rounded-xl px-3 py-2 font-mono text-xs leading-relaxed"
              >
                <code>{block.code}</code>
              </pre>
            );
          case 'blockquote':
            return (
              <blockquote
                key={key}
                className="glass-divider ui-text-secondary space-y-1 border-l-2 pl-3 italic"
              >
                {block.lines.map((line, lIdx) => (
                  <p key={`${key}-q-${lIdx}`}>
                    {renderInlineNodes(parseSafeInlineMarkdown(line), `${key}-q-${lIdx}`)}
                  </p>
                ))}
              </blockquote>
            );
          case 'ul':
            return (
              <ul key={key} className="list-disc space-y-1 pl-5">
                {block.items.map((item, iIdx) => (
                  <li key={`${key}-li-${iIdx}`} className="leading-relaxed">
                    {item.checked !== undefined && (
                      <span className="mr-1.5 font-mono text-xs">
                        {item.checked ? '[x]' : '[ ]'}
                      </span>
                    )}
                    {renderInlineNodes(parseSafeInlineMarkdown(item.text), `${key}-li-${iIdx}`)}
                  </li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol key={key} start={block.start} className="list-decimal space-y-1 pl-5">
                {block.items.map((item, iIdx) => (
                  <li key={`${key}-oli-${iIdx}`} className="leading-relaxed">
                    {renderInlineNodes(parseSafeInlineMarkdown(item), `${key}-oli-${iIdx}`)}
                  </li>
                ))}
              </ol>
            );
          case 'table': {
            const colCount = Math.max(
              block.headers.length,
              ...block.rows.map((r) => r.length),
              0
            );
            return (
              <div key={key} className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="glass-divider border-b">
                      {Array.from({ length: colCount }, (_, cIdx) => (
                        <th key={`${key}-th-${cIdx}`} className="ui-text px-2 py-1.5 font-semibold">
                          {renderInlineNodes(
                            parseSafeInlineMarkdown(block.headers[cIdx] ?? ''),
                            `${key}-th-${cIdx}`
                          )}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--glass-border)]">
                    {block.rows.map((row, rIdx) => (
                      <tr key={`${key}-tr-${rIdx}`}>
                        {Array.from({ length: colCount }, (_, cIdx) => (
                          <td key={`${key}-td-${rIdx}-${cIdx}`} className="px-2 py-1.5 align-top">
                            {renderInlineNodes(
                              parseSafeInlineMarkdown(row[cIdx] ?? ''),
                              `${key}-td-${rIdx}-${cIdx}`
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          }
          case 'hr':
            return <hr key={key} className="glass-divider my-2 border-t" />;
        }
      })}
    </div>
  );
});
