export type SupportedFileKind = 'pdf' | 'docx' | 'json' | 'csv' | 'markdown' | 'text' | 'code';

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB
export const MAX_EXTRACTED_CHARS = 250_000;

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'kt',
  'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'rb', 'php', 'sql', 'html', 'htm',
  'css', 'scss', 'sass', 'less', 'xml', 'yaml', 'yml', 'toml', 'ini', 'sh',
  'bash', 'zsh', 'graphql', 'gql', 'prisma', 'svelte', 'vue',
]);

export const FILE_INPUT_ACCEPT = [
  '.pdf',
  '.txt',
  '.md',
  '.markdown',
  '.docx',
  '.csv',
  '.json',
  ...Array.from(CODE_EXTENSIONS).map((ext) => `.${ext}`),
].join(',');

export function getFileExtension(filename: string): string {
  const lower = filename.trim().toLowerCase();
  const base = lower.split(/[\\/]/).pop() ?? lower;
  const idx = base.lastIndexOf('.');
  if (idx <= 0 || idx === base.length - 1) return '';
  return base.slice(idx + 1);
}

export function classifyFileKind(filename: string, mimeType = ''): SupportedFileKind | null {
  const ext = getFileExtension(filename);
  const mime = mimeType.toLowerCase();

  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (
    ext === 'docx' ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    return 'docx';
  }
  if (ext === 'json' || mime === 'application/json') return 'json';
  if (ext === 'csv' || mime === 'text/csv') return 'csv';
  if (ext === 'md' || ext === 'markdown' || mime === 'text/markdown') return 'markdown';
  if (ext === 'txt' || mime === 'text/plain') return 'text';
  if (CODE_EXTENSIONS.has(ext)) return 'code';
  return null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 10 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 10 ? 1 : 2)} MB`;
}

export function truncateExtractedText(raw: string, maxChars = MAX_EXTRACTED_CHARS): {
  text: string;
  truncated: boolean;
} {
  if (raw.length <= maxChars) {
    return { text: raw, truncated: false };
  }
  return {
    text: raw.slice(0, maxChars),
    truncated: true,
  };
}

/**
 * Selects the most relevant sections of extracted file text for a given query,
 * preserving section order and clearly noting when content was excluded.
 */
export function selectRelevantFileExcerpt(
  text: string,
  query: string,
  maxChars: number
): { excerpt: string; truncated: boolean } {
  const cleaned = text.trim();
  if (cleaned.length <= maxChars) {
    return { excerpt: cleaned, truncated: false };
  }
  if (maxChars <= 200) {
    return { excerpt: cleaned.slice(0, Math.max(0, maxChars)), truncated: true };
  }

  // Split into paragraphs/chunks ~600 chars
  const rawChunks = cleaned.split(/\n{2,}/);
  const chunks: Array<{ index: number; text: string; score: number }> = [];
  const terms = Array.from(
    new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 3)
    )
  );

  let buf = '';
  const pushChunk = (segment: string) => {
    const trimmed = segment.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (lower.includes(term)) score += 1;
    }
    chunks.push({ index: chunks.length, text: trimmed, score });
  };

  for (const part of rawChunks) {
    if (buf.length + part.length > 900 && buf.length > 0) {
      pushChunk(buf);
      buf = part;
    } else {
      buf = buf ? `${buf}\n\n${part}` : part;
    }
  }
  if (buf) pushChunk(buf);

  if (chunks.length <= 1) {
    return {
      excerpt: `${cleaned.slice(0, maxChars)}\n\n[...truncated: showing first ${maxChars} of ${cleaned.length} characters]`,
      truncated: true,
    };
  }

  // Always prefer opening overview chunk plus highest-scoring relevant chunks
  const ranked = [...chunks].sort((a, b) => {
    if (a.index === 0 && b.index !== 0) return -1;
    if (b.index === 0 && a.index !== 0) return 1;
    if (b.score !== a.score) return b.score - a.score;
    return a.index - b.index;
  });

  const picked: Array<{ index: number; text: string }> = [];
  let used = 0;
  for (const chunk of ranked) {
    const cost = chunk.text.length + 12;
    if (picked.length > 0 && used + cost > maxChars) continue;
    const clipped =
      chunk.text.length > maxChars
        ? chunk.text.slice(0, maxChars)
        : chunk.text;
    picked.push({ index: chunk.index, text: clipped });
    used += clipped.length + 12;
    if (used >= maxChars) break;
  }

  picked.sort((a, b) => a.index - b.index);
  const parts: string[] = [];
  for (let i = 0; i < picked.length; i += 1) {
    if (i > 0 && picked[i].index > picked[i - 1].index + 1) {
      parts.push('[...earlier/intermediate section omitted due to context limit...]');
    }
    parts.push(picked[i].text);
  }
  if (picked[picked.length - 1].index < chunks.length - 1) {
    parts.push('[...remaining section omitted due to context limit...]');
  }

  return {
    excerpt: parts.join('\n\n'),
    truncated: true,
  };
}
