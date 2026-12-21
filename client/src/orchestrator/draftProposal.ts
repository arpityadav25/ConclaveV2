const READY_TO_DRAFT_LINE_RE = /^[ \t]*READY_TO_DRAFT[ \t]*$/gm;

/**
 * Detects and removes standalone `READY_TO_DRAFT` marker lines from
 * Orchestrator model replies. Never intended to be run on user messages.
 */
export function detectAndStripReadyToDraftMarker(raw: string): {
  cleanText: string;
  hasMarker: boolean;
} {
  if (!raw) return { cleanText: '', hasMarker: false };
  const normalized = raw.replace(/\r\n?/g, '\n');
  let hasMarker = false;
  const stripped = normalized.replace(READY_TO_DRAFT_LINE_RE, () => {
    hasMarker = true;
    return '';
  });
  if (!hasMarker) {
    return { cleanText: raw, hasMarker: false };
  }
  const cleanText = stripped.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText, hasMarker: true };
}

/**
 * Defense-in-depth stripper for chat feed display, exports, rolling summaries,
 * retries, and model-swap handoffs.
 */
export function stripReadyToDraftMarker(raw: string): string {
  return detectAndStripReadyToDraftMarker(raw).cleanText;
}
