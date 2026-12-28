import { changeAgentModel, listProjectAgents } from '@/agents';
import { collabRunSettingKey, db, getSetting, SETTING_KEYS } from '@/db';
import type {
  AgentRecord,
  ClaimAuditConfidence,
  ClaimAuditIssue,
  ClaimAuditItem,
  ClaimAuditKind,
  ClaimsAuditResult,
  CollabRunRecord,
  FinalOutputAutoChecks,
  FinalOutputMode,
  FinalOutputRecord,
  ModelRecord,
  RequirementRecord,
  ResearchRequestItem,
  ResearchSourceRecord,
  VerifiedClaimAuditItem,
} from '@/db/types';
import { estimateTokens } from '@/orchestrator/context';
import { resolveRunRequirements } from '@/orchestrator/requirements';
import { extractJsonBlock } from '@/orchestrator/requirementsLogic';
import type { ProviderMessage } from '@/providers/types';
import { getModelKey, isVaultUnlocked } from '@/vault';
import { DEFAULT_ORCHESTRATOR_PROMPT } from '@seed/index';
import { callAgentModel, type CallAgentModelDeps, type CallAgentModelInput } from './callAgentModel';
import { formatClaimCandidates, scanClaimCandidates } from './claimsScan';
import { resolveContextWindow } from './context';
import { computeFinalOutputAutoChecks, formatAutoChecksLines } from './deliverableChecks';
import { formatCurrentUtcDateLine, formatInt } from './depth';
import { formatHandoffNotice, type RunFailedModelEntry } from './failover';
import { getFinalOutputMode } from './finalOutputLogic';
import { withProjectOperationLock } from './locks';
import { getProjectMemory, refreshProjectMemoryFromRun } from './projectMemory';
import {
  CLAIMS_AUDIT_PROTOCOL,
  CLAIMS_SOFTENING_PROTOCOL,
  getClaimsAuditProtocol,
} from './prompts';
import {
  classifyResearchErrorKind,
  deduplicateAndAssignSourceIds,
  executeResearchRequest,
  extractDomainFromUrl,
  formatResearchSourcesForContext,
  generateTestResearchSources,
  isCircuitBreakerResearchError,
  sanitizeResearchUrl,
} from './research';
import {
  getCollabTestMode,
  getRunRequiredLenses,
  getRunState,
  listLedgerItems,
  listRounds,
} from './runner';
import { appendTickerEvent, notifyProjectStoresChanged } from './runStore';
import {
  generateTestClaimsAuditResponse,
  generateTestClaimsSofteningResponse,
} from './testStandIn';
import { executeWithTruncationRetries } from './truncation';
import { sanitizeModelOutput, wrapUntrustedData } from './untrusted';

export const CLAIMS_AUDIT_DISCLAIMER =
  'Generated from model memory without sources. This is a list of statements to verify, not a fact-check.';
export const CLAIMS_AUDIT_VERIFIED_DISCLAIMER =
  'Checked against retrieved web sources where available, plus model review. Review both verified citations and flagged claims before publishing.';
export const CLAIMS_AUDIT_MAX_CHARS = 12_000;
export const CLAIMS_AUDIT_MAX_ITEMS = 15;
export const CLAIMS_AUDIT_MAX_QUOTE_WORDS = 25;
export const CLAIMS_AUDIT_MAX_EXPLANATION_CHARS = 300;
export const CLAIMS_AUDIT_MAX_SUGGESTED_FIX_CHARS = 200;
export const CLAIMS_AUDIT_MIN_SUGGESTED_FIX_CHARS = 12;
export const CLAIMS_AUDIT_TEMPERATURE = 0.2;

const DEFAULT_SUGGESTED_FIX_BY_ISSUE: Record<ClaimAuditIssue, string> = {
  likely_wrong: 'Check this statement against a reliable source and correct or remove it.',
  invented_precision: 'Replace the exact figure with an approximate range or ask the user for a source.',
  inconsistent: 'Reconcile this statement with the rest of the deliverable so both say the same thing.',
  overstated: 'Soften the wording or label it as approximate.',
  unverifiable: 'Ask the user for a source, verify it externally, or label it as needing verification.',
};

const VALID_KINDS = new Set<ClaimAuditKind>([
  'figure',
  'year',
  'percentage',
  'margin',
  'attribution',
  'acronym_expansion',
  'repeated_qualifier',
  'strategic_claim',
  'other',
]);

const VALID_ISSUES = new Set<ClaimAuditIssue>([
  'likely_wrong',
  'unverifiable',
  'invented_precision',
  'inconsistent',
  'overstated',
]);

const VALID_CONFIDENCES = new Set<ClaimAuditConfidence>(['low', 'medium', 'high']);

const ISSUE_PRIORITY: Record<ClaimAuditIssue, number> = {
  likely_wrong: 0,
  invented_precision: 1,
  inconsistent: 2,
  overstated: 3,
  unverifiable: 4,
};

const CONFIDENCE_PRIORITY: Record<ClaimAuditConfidence, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

export function getDeliverablePartKey(mode: FinalOutputMode): 'architecture' | 'development_prompt' {
  return mode === 'document' ? 'architecture' : 'development_prompt';
}

export function getDeliverableText(
  record: Pick<FinalOutputRecord, 'mode' | 'source' | 'architecture' | 'development_prompt'>
): string {
  const mode = getFinalOutputMode(record);
  const key = getDeliverablePartKey(mode);
  const raw = record[key] ?? '';
  return sanitizeModelOutput(raw) || raw.trim();
}

export function truncateDeliverableForAudit(text: string): {
  auditedText: string;
  truncatedNote?: string;
} {
  const clean = text.trim();
  if (clean.length <= CLAIMS_AUDIT_MAX_CHARS) {
    return { auditedText: clean };
  }
  return {
    auditedText: clean.slice(0, CLAIMS_AUDIT_MAX_CHARS),
    truncatedNote: `Deliverable truncated to first ${formatInt(CLAIMS_AUDIT_MAX_CHARS)} of ${formatInt(clean.length)} characters for audit.`,
  };
}

function truncateWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return text.trim();
  return words.slice(0, maxWords).join(' ');
}

function truncateChars(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 3).trimEnd()}...`;
}

/**
 * Normalizes markdown formatting, quotes, and whitespace for verbatim quote matching.
 */
export function normalizeForQuoteMatch(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(^|\s)[*_](?=\S)|(?<=\S)[*_](\s|$|[.,;:!?])/g, '$1$2')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function formatShortRequirementsForAudit(approvedReq: RequirementRecord | null): string {
  if (!approvedReq?.content) return 'No approved requirements supplied.';
  const c = approvedReq.content;
  const lines: string[] = [];
  if (c.project_overview?.objective) lines.push(`Objective: ${c.project_overview.objective}`);
  if (c.project_overview?.intended_outcome) {
    lines.push(`Intended outcome: ${c.project_overview.intended_outcome}`);
  }
  if (c.final_output?.deliverable) {
    lines.push(`Deliverable: ${c.final_output.deliverable}`);
  }
  if ((c.functional_requirements ?? []).length > 0) {
    lines.push('Key requirements:');
    for (const fr of c.functional_requirements.slice(0, 8)) {
      lines.push(`- ${fr}`);
    }
  }
  if ((c.constraints ?? []).length > 0) {
    lines.push('Constraints:');
    for (const con of c.constraints.slice(0, 5)) {
      lines.push(`- ${con}`);
    }
  }
  return lines.join('\n') || 'No structured requirements details available.';
}

export interface BuildClaimsAuditContextInput {
  approvedReq: RequirementRecord | null;
  deliverableText: string;
  contextWindow: number;
  repairErrors?: string[];
  handoff?: { previousModelName?: string | null } | null;
  verifiedSources?: ResearchSourceRecord[];
  researchEnabled?: boolean;
  /** Optional injectable timestamp/date for deterministic UTC date header in tests. */
  now?: number | Date;
}

export type BuildClaimsAuditContextResult =
  | {
      ok: true;
      messages: ProviderMessage[];
      auditedText: string;
      truncatedNote?: string;
      scannerCandidatesCount: number;
      estimatedTokens: number;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Pure context builder for the claims audit call.
 * Includes: short approved requirements, capped deliverable text, and deterministic
 * scanner candidates. Excludes ledger, transcripts, and drafting source policy.
 */
export function buildClaimsAuditContext(
  input: BuildClaimsAuditContextInput
): BuildClaimsAuditContextResult {
  const { auditedText, truncatedNote } = truncateDeliverableForAudit(input.deliverableText);
  if (!auditedText) {
    return { ok: false, error: 'Deliverable text is empty; nothing to audit.' };
  }

  const candidates = scanClaimCandidates(auditedText);
  const formattedCandidates = formatClaimCandidates(candidates);
  const shortReqs = formatShortRequirementsForAudit(input.approvedReq);
  const hasSources = Boolean(input.verifiedSources && input.verifiedSources.length > 0);
  const researchMode = Boolean(input.researchEnabled || hasSources);

  const systemPrompt = getClaimsAuditProtocol(researchMode);

  const sections: string[] = [];
  if (input.handoff) {
    sections.push(
      formatHandoffNotice({
        agentName: 'Orchestrator',
        primaryTagName: 'Claims Audit',
        roundNumber: null,
        step: 'orchestrator_update',
        previousModelName: input.handoff.previousModelName ?? null,
      })
    );
  }
  if (input.repairErrors && input.repairErrors.length > 0) {
    sections.push(
      wrapUntrustedData(
        'JSON Validation Errors From Previous Attempt',
        `- ${input.repairErrors.join('\n- ')}\n\nFix these errors and return ONLY valid JSON matching the Claims Audit schema. Every quote must be copied verbatim from the deliverable.`
      )
    );
  }
  sections.push(formatCurrentUtcDateLine(input.now));
  sections.push(
    wrapUntrustedData('1. Approved Requirements (short form)', shortReqs),
    wrapUntrustedData(
      truncatedNote
        ? `2. Deliverable Text (${truncatedNote})`
        : '2. Deliverable Text',
      auditedText
    ),
    wrapUntrustedData(
      '3. Deterministic Scanner Candidates (anchors)',
      formattedCandidates || 'No automated scanner candidates detected.'
    )
  );
  const baseSections = [...sections];
  const trailingInstruction = researchMode
    ? 'Do not flag values, budgets, places, dates, or targets copied directly from Approved Requirements. Compare factual statements against Verified Research Sources if supplied and never invent URLs outside them. Return JSON only: { "items": [...], "verified_claims": [...], "summary": "..." }.'
    : 'Do not flag values, budgets, places, dates, or targets copied directly from Approved Requirements. Remember: you cannot browse or verify external sources. Return JSON only: { "items": [...], "summary": "..." }.';

  const safeWindow =
    Number.isFinite(input.contextWindow) && input.contextWindow > 0
      ? input.contextWindow
      : 16_000;
  const budgetTokens = Math.floor(safeWindow * 0.85);

  const sourceCaps = hasSources
    ? Array.from(
        new Set(
          [Math.min(30, input.verifiedSources!.length), 18, 12, 6].map((n) =>
            Math.min(n, input.verifiedSources!.length)
          )
        )
      )
    : [0];

  const selectSourcesForAuditCap = (
    sources: ReadonlyArray<ResearchSourceRecord>,
    cap: number
  ): ReadonlyArray<ResearchSourceRecord> => {
    if (sources.length <= cap) return sources;
    const runSources = sources.filter((s) => s.source_origin !== 'claims_audit');
    const auditSources = sources.filter((s) => s.source_origin === 'claims_audit');
    if (runSources.length === 0 || auditSources.length === 0) {
      return sources.slice(-cap);
    }
    const maxRun = Math.min(runSources.length, Math.max(1, Math.ceil(cap / 2)));
    const keptRun = runSources.slice(0, maxRun);
    const remaining = cap - keptRun.length;
    const keptAudit = remaining > 0 ? auditSources.slice(-remaining) : [];
    const keptIds = new Set([...keptRun, ...keptAudit].map((s) => s.id));
    return sources.filter((s) => keptIds.has(s.id)).slice(0, cap);
  };

  let userContent = '';
  let estimated = 0;
  for (const cap of sourceCaps) {
    const attemptSections = [...baseSections];
    if (hasSources && cap > 0) {
      const selectedSources = selectSourcesForAuditCap(input.verifiedSources!, cap);
      attemptSections.push(
        wrapUntrustedData(
          '4. Verified Research Sources (retrieved via web search)',
          formatResearchSourcesForContext(selectedSources, selectedSources.length)
        )
      );
    }
    attemptSections.push(trailingInstruction);
    userContent = attemptSections.join('\n\n');
    estimated = estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
    if (estimated <= budgetTokens) break;
  }

  if (estimated > budgetTokens) {
    return {
      ok: false,
      error: `Context window too small for claims audit (estimated ${formatInt(estimated)} tokens exceeds budget of ${formatInt(budgetTokens)} tokens).`,
    };
  }

  return {
    ok: true,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    auditedText,
    ...(truncatedNote ? { truncatedNote } : {}),
    scannerCandidatesCount: candidates.length,
    estimatedTokens: estimated,
  };
}

const CLAIM_QUERY_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'between', 'both', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'during', 'each', 'for', 'from', 'had', 'has', 'have',
  'having', 'here', 'how', 'however', 'in', 'into', 'is', 'it', 'its', 'may', 'might', 'more',
  'moreover', 'most', 'must', 'no', 'not', 'of', 'on', 'only', 'or', 'other', 'our', 'over',
  'per', 'should', 'since', 'so', 'some', 'such', 'than', 'that', 'the', 'their', 'them',
  'then', 'there', 'therefore', 'these', 'they', 'this', 'those', 'through', 'thus', 'to',
  'under', 'until', 'up', 'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which',
  'while', 'who', 'will', 'with', 'within', 'without', 'would', 'according', 'also', 'note',
  'report', 'reported', 'reports', 'shows', 'show', 'shown', 'state', 'stated', 'states',
  'approximately', 'roughly', 'nearly', 'about', 'around', 'using', 'used', 'based',
  'overview', 'brief', 'research', 'analysis', 'introduction', 'conclusion', 'summary',
  'section', 'scope', 'methodology', 'nationwide', 'dynamics', 'background', 'chapter',
  'comprehensive', 'detailed', 'overall', 'general', 'key', 'main', 'findings', 'highlights',
  'executive', 'notes', 'study', 'review', 'document', 'guide', 'draft', 'table', 'heading',
  'context', 'ten', 'decade',
]);

export function buildClaimVerificationQuery(sentence: string): string {
  const cleaned = sentence
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\[(?:S-\d+|ref-\d+|\d+)\]/gi, ' ')
    .replace(/(\d),(?=\d)/g, '$1')
    .replace(/['’]s\b/gi, '')
    .replace(/[`*_#<>|]+/g, ' ')
    .replace(/[^\w\s.%/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';

  const rawTokens = cleaned
    .split(' ')
    .map((t) => t.replace(/^[-./]+|[-./]+$/g, ''))
    .filter((t) => t.length > 0);

  const candidates: Array<{ token: string; lower: string; index: number; score: number }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawTokens.length; i++) {
    const token = rawTokens[i];
    const lower = token.toLowerCase();
    if (seen.has(lower)) continue;
    if (CLAIM_QUERY_STOPWORDS.has(lower)) continue;
    if (token.length === 1 && !/\d/.test(token)) continue;
    seen.add(lower);

    let score = 1;
    if (/\d/.test(token)) score += 3;
    if (/^[A-Z]{2,}(?:-\d+)?$/.test(token)) score += 3;
    else if (i > 0 && /^[A-Z][a-z]/.test(token)) score += 2;
    else if (i === 0 && /^[A-Z][a-z]/.test(token)) score += 1;
    if (token.length >= 6) score += 1;
    candidates.push({ token, lower, index: i, score });
  }

  if (candidates.length < 2) {
    return cleaned.slice(0, 120).trim();
  }

  const MAX_TOKENS = 10;
  const MAX_CHARS = 120;
  const picked = [...candidates]
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index))
    .slice(0, MAX_TOKENS)
    .sort((a, b) => a.index - b.index);

  let query = '';
  for (const item of picked) {
    const next = query ? `${query} ${item.token}` : item.token;
    if (next.length > MAX_CHARS) break;
    query = next;
  }
  return query || cleaned.slice(0, MAX_CHARS).trim();
}

const CLAIM_VERB_RE =
  /\b(?:is|are|was|were|be|been|being|has|have|had|do|does|did|will|would|can|could|may|might|shall|should|must|lost|gained|rose|fell|dropped|increased|decreased|reached|remained|declined|grew|exceeded|averaged|totaled|totalled|accounted|represented|estimated|reported|found|showed|shows|covers|covered|spans|spanned|employs|employed|produces|produced|costs|cost|requires|required|includes|included|contains|contained|holds|held|makes|made|uses|used|gives|gave|takes|took|runs|ran|sets|set|leads|led|cuts|cut|adds|added|builds|built|tracks|tracked|measures|measured|exceeds|equals|stands|stood|ranks|ranked|falls|rises|grows|declines|reaches|remains|accounts|represents|totals|averages|estimates|predicts|projects|states|claims|cites|indicates|suggests|confirms|reveals|publishes|published|announced|launched|enacted|passed|signed|adopted|banned|mandated|recorded|created|generated|emitted|absorbed|planted|cleared|burned|deforested|reforested|occurred|caused|reduced|expanded|shrank|peaked|climbed|averaged|spans|covers)\b/i;

const PRIORITY_CLAIM_KINDS = new Set(['figure', 'year', 'percentage', 'attribution']);

function normalizeHeadingKey(raw: string): string {
  return raw
    .replace(/^#{1,6}\s+/, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/[^a-z0-9]+/gi, ' ')
    .trim()
    .toLowerCase();
}

function extractHeadingKeysFromMarkdown(text: string): Set<string> {
  const keys = new Set<string>();
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (const originalLine of lines) {
    const trimmed = originalLine.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) {
      const key = normalizeHeadingKey(trimmed);
      if (key) keys.add(key);
      continue;
    }
    const stripped = trimmed.replace(/(\*\*|__|~~|`)/g, '').trim();
    const alpha = stripped.replace(/[^a-zA-Z]/g, '');
    if (alpha.length >= 4 && alpha === alpha.toUpperCase()) {
      const key = normalizeHeadingKey(stripped);
      if (key) keys.add(key);
    }
  }
  return keys;
}

/**
 * Returns true when a candidate sentence looks like a factual prose claim rather
 * than a markdown heading, all-caps line, or short verbless label.
 */
export function isFactualClaimSentence(
  sentence: string,
  headingKeys?: ReadonlySet<string>
): boolean {
  const trimmed = sentence.replace(/\s+/g, ' ').trim();
  if (!trimmed) return false;
  if (/^#{1,6}\s+/.test(trimmed)) return false;

  const alpha = trimmed.replace(/[^a-zA-Z]/g, '');
  if (alpha.length >= 4 && alpha === alpha.toUpperCase()) return false;

  if (headingKeys && headingKeys.size > 0) {
    const key = normalizeHeadingKey(trimmed);
    if (key && headingKeys.has(key)) return false;
  }

  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length < 6 && !CLAIM_VERB_RE.test(trimmed)) {
    return false;
  }
  return true;
}

export interface SelectedClaimsAuditQueries {
  queries: string[];
  totalFlagged: number;
}

/**
 * Selects up to `max` web-verification queries from factual claim candidates only.
 * Skips markdown headings, all-caps lines, and short verbless lines, and prefers
 * figure, year, percentage, and attribution claims.
 */
export function selectClaimsAuditSearchQueries(
  text: string,
  max = 3
): SelectedClaimsAuditQueries {
  if (!text || !text.trim()) return { queries: [], totalFlagged: 0 };
  const headingKeys = extractHeadingKeysFromMarkdown(text);
  const rawCandidates = scanClaimCandidates(text, { max: 40 });

  const bySentence = new Map<
    string,
    { sentence: string; priority: boolean; firstIndex: number }
  >();
  for (let i = 0; i < rawCandidates.length; i += 1) {
    const cand = rawCandidates[i];
    if (!isFactualClaimSentence(cand.sentence, headingKeys)) continue;
    const key = normalizeHeadingKey(cand.sentence);
    if (!key) continue;
    const isPriority = PRIORITY_CLAIM_KINDS.has(cand.kind);
    const existing = bySentence.get(key);
    if (existing) {
      if (isPriority) existing.priority = true;
    } else {
      bySentence.set(key, {
        sentence: cand.sentence,
        priority: isPriority,
        firstIndex: i,
      });
    }
  }

  const ranked = Array.from(bySentence.values()).sort((a, b) => {
    if (a.priority !== b.priority) return a.priority ? -1 : 1;
    return a.firstIndex - b.firstIndex;
  });

  const queries: string[] = [];
  const seenQueries = new Set<string>();
  const cap = Math.max(0, Math.floor(max));
  for (const item of ranked) {
    if (queries.length >= cap) break;
    const cleanQuery = buildClaimVerificationQuery(item.sentence);
    if (!cleanQuery || seenQueries.has(cleanQuery.toLowerCase())) continue;
    seenQueries.add(cleanQuery.toLowerCase());
    queries.push(cleanQuery);
  }

  return {
    queries,
    totalFlagged: ranked.length,
  };
}

export type ParseClaimsAuditResult =
  | {
      ok: true;
      items: ClaimAuditItem[];
      verified_claims?: VerifiedClaimAuditItem[];
      summary: string;
      droppedQuotes: number;
    }
  | {
      ok: false;
      errors: string[];
      droppedQuotes: number;
      allQuotesDropped?: boolean;
    };

/**
 * Strictly parses and validates the model's claims-audit JSON response.
 * Drops items whose quote is not a verbatim substring of `auditedText` after
 * whitespace/markdown normalization. If the model returned items and ALL were
 * dropped, treats the response as invalid so a repair retry can run.
 */
export function parseAndValidateClaimsAudit(
  rawText: string,
  auditedText: string,
  options: { verifiedSources?: readonly ResearchSourceRecord[] } = {}
): ParseClaimsAuditResult {
  const jsonBlock = extractJsonBlock(rawText);
  if (!jsonBlock) {
    return {
      ok: false,
      errors: ['Response did not contain a valid JSON object.'],
      droppedQuotes: 0,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonBlock);
  } catch (err) {
    return {
      ok: false,
      errors: [`Invalid JSON: ${err instanceof Error ? err.message : 'parse error'}.`],
      droppedQuotes: 0,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      errors: ['Root JSON value must be an object with "items" and "summary".'],
      droppedQuotes: 0,
    };
  }

  const obj = parsed as Record<string, unknown>;
  const errors: string[] = [];

  if (!Array.isArray(obj.items)) {
    errors.push('"items" must be an array.');
  }
  if (typeof obj.summary !== 'string' || !sanitizeModelOutput(obj.summary).trim()) {
    errors.push('"summary" must be a non-empty string.');
  }

  if (errors.length > 0) {
    return { ok: false, errors, droppedQuotes: 0 };
  }

  const allowedUrls = new Set(
    (options.verifiedSources ?? []).map((s) => s.url.toLowerCase())
  );
  const sourceByUrl = new Map<string, ResearchSourceRecord>();
  for (const s of options.verifiedSources ?? []) {
    sourceByUrl.set(s.url.toLowerCase(), s);
  }

  const validateSuppliedUrl = (rawUrl: unknown): string | undefined => {
    const safeUrl = sanitizeResearchUrl(rawUrl);
    if (!safeUrl) return undefined;
    if (!allowedUrls.has(safeUrl.toLowerCase())) {
      return undefined;
    }
    return safeUrl;
  };

  const rawItems = obj.items as unknown[];
  const normDeliverable = normalizeForQuoteMatch(auditedText);
  const kept: ClaimAuditItem[] = [];
  let droppedQuotes = 0;

  for (let i = 0; i < rawItems.length; i += 1) {
    const raw = rawItems[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`items[${i}] must be an object.`);
      continue;
    }
    const e = raw as Record<string, unknown>;
    const rawQuote = typeof e.quote === 'string' ? sanitizeModelOutput(e.quote).trim() : '';
    const rawKind = typeof e.kind === 'string' ? e.kind.trim().toLowerCase() : '';
    const rawIssue = typeof e.issue === 'string' ? e.issue.trim().toLowerCase() : '';
    const rawExplanation =
      typeof e.explanation === 'string' ? sanitizeModelOutput(e.explanation).trim() : '';
    const rawFix =
      typeof e.suggested_fix === 'string' ? sanitizeModelOutput(e.suggested_fix).trim() : '';
    const rawConfidence =
      typeof e.confidence === 'string' ? e.confidence.trim().toLowerCase() : '';
    const rawVerification =
      typeof e.verification === 'string' ? e.verification.trim().toLowerCase() : '';
    const verification: ClaimAuditItem['verification'] | undefined =
      rawVerification === 'unsourced' || rawVerification === 'contradicted'
        ? rawVerification
        : undefined;
    const safeItemUrl = validateSuppliedUrl(e.source_url);

    if (!rawQuote) {
      errors.push(`items[${i}].quote must be a non-empty string.`);
      continue;
    }
    if (!VALID_KINDS.has(rawKind as ClaimAuditKind)) {
      errors.push(`items[${i}].kind is invalid (got "${rawKind}").`);
      continue;
    }
    if (!VALID_ISSUES.has(rawIssue as ClaimAuditIssue)) {
      errors.push(`items[${i}].issue is invalid (got "${rawIssue}").`);
      continue;
    }
    if (!rawExplanation) {
      errors.push(`items[${i}].explanation must be a non-empty string.`);
      continue;
    }
    if (!rawFix) {
      errors.push(`items[${i}].suggested_fix must be a non-empty string.`);
      continue;
    }
    if (!VALID_CONFIDENCES.has(rawConfidence as ClaimAuditConfidence)) {
      errors.push(`items[${i}].confidence must be "low", "medium", or "high" (got "${rawConfidence}").`);
      continue;
    }

    const normQuote = normalizeForQuoteMatch(rawQuote);
    if (!normQuote || !normDeliverable.includes(normQuote)) {
      droppedQuotes += 1;
      continue;
    }

    const normalizedFix =
      rawFix.length < CLAIMS_AUDIT_MIN_SUGGESTED_FIX_CHARS
        ? DEFAULT_SUGGESTED_FIX_BY_ISSUE[rawIssue as ClaimAuditIssue]
        : rawFix;

    kept.push({
      id: '',
      quote: truncateWords(rawQuote, CLAIMS_AUDIT_MAX_QUOTE_WORDS),
      kind: rawKind as ClaimAuditKind,
      issue: rawIssue as ClaimAuditIssue,
      explanation: truncateChars(rawExplanation, CLAIMS_AUDIT_MAX_EXPLANATION_CHARS),
      suggested_fix: truncateChars(normalizedFix, CLAIMS_AUDIT_MAX_SUGGESTED_FIX_CHARS),
      confidence: rawConfidence as ClaimAuditConfidence,
      ...(verification ? { verification } : {}),
      ...(safeItemUrl ? { source_url: safeItemUrl } : {}),
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors, droppedQuotes };
  }

  const keptVerified: VerifiedClaimAuditItem[] = [];
  if (Array.isArray(obj.verified_claims)) {
    const rawVerified = obj.verified_claims as unknown[];
    for (const raw of rawVerified.slice(0, CLAIMS_AUDIT_MAX_ITEMS)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const v = raw as Record<string, unknown>;
      const rawQuote = typeof v.quote === 'string' ? sanitizeModelOutput(v.quote).trim() : '';
      const rawExplanation =
        typeof v.explanation === 'string' ? sanitizeModelOutput(v.explanation).trim() : '';
      const safeUrl = validateSuppliedUrl(v.source_url);
      if (!rawQuote || !rawExplanation || !safeUrl) {
        continue;
      }
      const normQuote = normalizeForQuoteMatch(rawQuote);
      if (!normQuote || !normDeliverable.includes(normQuote)) {
        droppedQuotes += 1;
        continue;
      }
      const matchedSource = sourceByUrl.get(safeUrl.toLowerCase());
      const rawTitle =
        typeof v.source_title === 'string' && sanitizeModelOutput(v.source_title).trim()
          ? sanitizeModelOutput(v.source_title).trim()
          : matchedSource?.title || extractDomainFromUrl(safeUrl) || 'Source';
      keptVerified.push({
        id: `V-${keptVerified.length + 1}`,
        quote: truncateWords(rawQuote, CLAIMS_AUDIT_MAX_QUOTE_WORDS),
        explanation: truncateChars(rawExplanation, CLAIMS_AUDIT_MAX_EXPLANATION_CHARS),
        source_title: truncateChars(rawTitle, 140),
        source_url: safeUrl,
      });
    }
  }

  if (rawItems.length > 0 && kept.length === 0 && keptVerified.length === 0) {
    return {
      ok: false,
      errors: [
        `All ${droppedQuotes} returned quote(s) failed verbatim matching against the deliverable text. Copy every quote verbatim from the deliverable.`,
      ],
      droppedQuotes,
      allQuotesDropped: true,
    };
  }

  kept.sort((a, b) => {
    const issueDiff = ISSUE_PRIORITY[a.issue] - ISSUE_PRIORITY[b.issue];
    if (issueDiff !== 0) return issueDiff;
    return CONFIDENCE_PRIORITY[a.confidence] - CONFIDENCE_PRIORITY[b.confidence];
  });

  const finalItems = kept.slice(0, CLAIMS_AUDIT_MAX_ITEMS).map((item, idx) => ({
    ...item,
    id: `C-${idx + 1}`,
  }));

  return {
    ok: true,
    items: finalItems,
    ...(keptVerified.length > 0 ? { verified_claims: keptVerified } : {}),
    summary: truncateChars(sanitizeModelOutput(obj.summary as string).trim(), 320),
    droppedQuotes,
  };
}

/**
 * Deterministic fallback audit built solely from claimsScan.ts candidates.
 */
export function fallbackFromScan(
  auditedText: string,
  error: string,
  options: { truncatedNote?: string; now?: number } = {}
): ClaimsAuditResult {
  const candidates = scanClaimCandidates(auditedText, { max: CLAIMS_AUDIT_MAX_ITEMS });
  const items: ClaimAuditItem[] = candidates.map((c, idx) => ({
    id: `C-${idx + 1}`,
    quote: truncateWords(c.sentence, CLAIMS_AUDIT_MAX_QUOTE_WORDS),
    kind: c.kind,
    issue: 'unverifiable',
    explanation: truncateChars(
      c.note
        ? `Automatic scan: please verify this statement (${c.note}).`
        : 'Automatic scan: please verify this statement.',
      CLAIMS_AUDIT_MAX_EXPLANATION_CHARS
    ),
    suggested_fix: 'Verify against a reliable source, soften, or label as approximate.',
    confidence: 'low',
    from_scan: true,
  }));

  return {
    status: 'fallback',
    source: 'scan_only',
    generated_at: options.now ?? Date.now(),
    items,
    summary:
      items.length > 0
        ? `Automatic scan found ${items.length} statement${items.length === 1 ? '' : 's'} to verify.`
        : 'Automatic scan found no numeric or attributed statements to flag.',
    ...(options.truncatedNote ? { truncated_note: options.truncatedNote } : {}),
    error: truncateChars(error, 300),
  };
}

const ISSUE_LABELS: Record<ClaimAuditIssue, string> = {
  likely_wrong: 'Likely wrong',
  invented_precision: 'Invented precision',
  inconsistent: 'Inconsistent',
  overstated: 'Overstated',
  unverifiable: 'Unverifiable',
};

export function formatClaimAuditIssueLabel(issue: ClaimAuditIssue): string {
  return ISSUE_LABELS[issue] ?? issue;
}

/**
 * Formats a ClaimsAuditResult as plain text for copy and `.txt` download.
 * Always includes the disclaimer and Final Output version.
 */
export function formatClaimsWebChecksLine(
  audit: Pick<ClaimsAuditResult, 'searches_used' | 'provider'>
): string | null {
  if (typeof audit.searches_used !== 'number' || audit.searches_used <= 0) return null;
  const n = audit.searches_used;
  const prov = (audit.provider ?? '').trim() || 'configured provider';
  return `Web checks: ${n} search${n === 1 ? '' : 'es'} via ${prov}`;
}

export function allFlaggedClaimsChecked(
  audit: Pick<ClaimsAuditResult, 'research_used' | 'checked_claims_count' | 'flagged_claims_count'>
): boolean {
  if (!audit.research_used) return false;
  if (
    typeof audit.flagged_claims_count !== 'number' ||
    audit.flagged_claims_count <= 0 ||
    typeof audit.checked_claims_count !== 'number'
  ) {
    return false;
  }
  return audit.checked_claims_count >= audit.flagged_claims_count;
}

export function formatClaimsCoverageLine(
  audit: Pick<
    ClaimsAuditResult,
    'research_used' | 'searches_used' | 'checked_claims_count' | 'flagged_claims_count'
  >
): string | null {
  const flagged = audit.flagged_claims_count;
  if (typeof flagged !== 'number' || flagged <= 0) return null;
  if (
    !audit.research_used &&
    !(typeof audit.searches_used === 'number' && audit.searches_used > 0) &&
    typeof audit.checked_claims_count !== 'number'
  ) {
    return null;
  }
  const checked =
    typeof audit.checked_claims_count === 'number'
      ? Math.max(0, Math.min(flagged, audit.checked_claims_count))
      : 0;
  return `Web check covered ${checked} of ${flagged} flagged claims; the rest are not checked.`;
}

export function formatClaimsAuditText(
  audit: ClaimsAuditResult,
  version: number,
  autoChecks?: FinalOutputAutoChecks | null
): string {
  const webChecksLine = formatClaimsWebChecksLine(audit);
  const coverageLine = formatClaimsCoverageLine(audit);
  const lines: string[] = [
    `Claims to Check — Final Output v${version}`,
    audit.research_used ? CLAIMS_AUDIT_VERIFIED_DISCLAIMER : CLAIMS_AUDIT_DISCLAIMER,
    `Source: ${audit.source === 'scan_only' ? 'Automatic scan (fallback)' : audit.research_used ? 'Model audit + web search' : 'Model audit'} | Status: ${audit.status}`,
    ...(webChecksLine ? [webChecksLine] : []),
    ...(coverageLine ? [coverageLine] : []),
  ];
  if (audit.stale) {
    lines.push(
      `WARNING: Stale audit — ${audit.stale_reason || 'deliverable was edited after this audit ran.'} Re-run Claims audit to refresh.`
    );
  }
  if (autoChecks) {
    lines.push('', ...formatAutoChecksLines(autoChecks));
  }
  if (audit.truncated_note) lines.push(audit.truncated_note);
  if (audit.error) lines.push(`Note: ${audit.error}`);
  if (audit.summary) lines.push('', `Summary: ${audit.summary}`);

  lines.push('');
  const verifiedClaims = audit.verified_claims ?? [];
  if (verifiedClaims.length > 0) {
    lines.push(`Verified Against Sources (${verifiedClaims.length}):`);
    for (const v of verifiedClaims) {
      lines.push(`${v.id} [Verified]`);
      lines.push(`Quote: "${v.quote}"`);
      lines.push(`Check: ${v.explanation}`);
      lines.push(`Source: ${v.source_title} (${v.source_url})`);
      lines.push('');
    }
  }

  if (audit.items.length === 0) {
    if (verifiedClaims.length > 0) {
      if (allFlaggedClaimsChecked(audit)) {
        lines.push('No remaining unverified or contradicted claims flagged.');
      }
    } else {
      lines.push('No concerns flagged. This is not verification.');
    }
    const auditSources = audit.retrieved_sources ?? [];
    if (auditSources.length > 0) {
      lines.push('', `Sources checked (${auditSources.length}):`);
      for (const s of auditSources) {
        const safeTitle =
          sanitizeModelOutput(s.title).replace(/\s+/g, ' ').trim() || s.domain || 'Source';
        const safeUrl = sanitizeResearchUrl(s.url);
        lines.push(safeUrl ? `- [${s.id}] ${safeTitle} (${safeUrl})` : `- [${s.id}] ${safeTitle}`);
      }
    }
    return lines.join('\n').trimEnd();
  }

  for (const item of audit.items) {
    const tags = [
      formatClaimAuditIssueLabel(item.issue),
      `confidence: ${item.confidence}`,
      ...(item.verification === 'contradicted' ? ['Contradicted by source'] : []),
      ...(item.from_scan ? ['Automatic scan'] : []),
    ];
    lines.push(`${item.id} [${tags.join(' | ')}]`);
    lines.push(`Quote: "${item.quote}"`);
    lines.push(`Why: ${item.explanation}`);
    if (item.source_url) lines.push(`Source: ${item.source_url}`);
    lines.push(`Fix: ${item.suggested_fix}`);
    lines.push('');
  }
  const auditSources = audit.retrieved_sources ?? [];
  if (auditSources.length > 0) {
    lines.push(`Sources checked (${auditSources.length}):`);
    for (const s of auditSources) {
      const safeTitle =
        sanitizeModelOutput(s.title).replace(/\s+/g, ' ').trim() || s.domain || 'Source';
      const safeUrl = sanitizeResearchUrl(s.url);
      lines.push(safeUrl ? `- [${s.id}] ${safeTitle} (${safeUrl})` : `- [${s.id}] ${safeTitle}`);
    }
  }
  return lines.join('\n').trimEnd();
}

function defaultHasModelKey(model: ModelRecord): boolean {
  if (!model.has_key) return false;
  if (!isVaultUnlocked()) return true;
  return Boolean(getModelKey(model.id));
}

export interface RunClaimsAuditCallbacks {
  onStatus?: (message: string) => void;
  onTicker?: CallAgentModelInput['onTicker'];
  onSwap?: CallAgentModelInput['onSwap'];
  signal?: AbortSignal;
}

export interface RunClaimsAuditDeps {
  callAgentModelDeps?: CallAgentModelDeps;
  now?: () => number;
}

export interface RunClaimsAuditOptions {
  skipLock?: boolean;
  useWebResearch?: boolean;
}

/**
 * Runs a claims audit against the finished deliverable of a Final Output record.
 * Never modifies the deliverable content or the FinalOutputRecord's own status.
 * On failure after retries, saves a 'fallback' result built from claimsScan.ts.
 */
export async function runClaimsAudit(
  projectId: string,
  finalOutputId: string,
  callbacks: RunClaimsAuditCallbacks = {},
  deps: RunClaimsAuditDeps = {},
  options: RunClaimsAuditOptions = {}
): Promise<ClaimsAuditResult> {
  const execute = async (): Promise<ClaimsAuditResult> => {
    const nowFn = deps.now ?? (() => Date.now());
    const [project, runState, record, agents, orchPrompt, testMode, ledger, rounds] =
      await Promise.all([
        db.projects.get(projectId),
        getRunState(projectId),
        db.final_outputs.get(finalOutputId),
        listProjectAgents(projectId),
        getSetting(SETTING_KEYS.ORCHESTRATOR_PROMPT),
        getCollabTestMode(),
        listLedgerItems(projectId),
        listRounds(projectId),
      ]);
    const approvedReq = await resolveRunRequirements(projectId, runState);

    if (!project || !record || record.project_id !== projectId) {
      throw new Error('Final output version not found for claims audit.');
    }

    const deliverableText = getDeliverableText(record);
    const { auditedText, truncatedNote } = truncateDeliverableForAudit(deliverableText);

    const persistAudit = async (audit: ClaimsAuditResult): Promise<ClaimsAuditResult> => {
      let saved = false;
      const runSources = runState?.research_sources ?? [];
      const seenSourceIds = new Set(runSources.map((s) => s.id));
      const combinedSources = [
        ...runSources,
        ...(audit.retrieved_sources ?? []).filter((s) => !seenSourceIds.has(s.id)),
      ];
      await db.transaction('rw', [db.final_outputs], async () => {
        const latest = await db.final_outputs.get(finalOutputId);
        if (latest && latest.project_id === projectId) {
          const autoChecks = computeFinalOutputAutoChecks(latest, approvedReq, nowFn(), {
            ledger,
            rounds,
            requiredLenses: runState ? getRunRequiredLenses(runState) : [],
            researchSources: combinedSources,
            verifiedClaims: audit.verified_claims,
            researchEnabled: Boolean(runState?.research_enabled),
          });
          const updated: FinalOutputRecord = {
            ...latest,
            claims_audit: audit,
            auto_checks: autoChecks,
          };
          await db.final_outputs.put(updated);
          saved = true;
        }
      });
      if (saved) {
        let updatedMemory = false;
        if (runState.status === 'ended' && runState.end_reason !== 'stopped_by_user') {
          try {
            const existingMem = await getProjectMemory(projectId);
            if (!existingMem || existingMem.generated_by !== 'user') {
              await refreshProjectMemoryFromRun(projectId, {
                testMode,
                useModel: false,
              });
              updatedMemory = true;
            }
          } catch {
            // Non-fatal: never fail claims audit persistence if memory refresh errors
          }
        }
        notifyProjectStoresChanged(
          projectId,
          updatedMemory ? ['final_outputs', 'workspace'] : ['final_outputs']
        );
      }
      return audit;
    };

    if (!auditedText) {
      return persistAudit({
        ...fallbackFromScan('', 'Deliverable text is empty.', { now: nowFn() }),
        tokens_in: 0,
        tokens_out: 0,
      });
    }

    const orchestrator = agents.find((a) => a.kind === 'orchestrator');
    if (!orchestrator && !deps.callAgentModelDeps?.invokeModel && !testMode) {
      return persistAudit({
        ...fallbackFromScan(auditedText, 'Orchestrator slot not found.', {
          truncatedNote,
          now: nowFn(),
        }),
        tokens_in: 0,
        tokens_out: 0,
      });
    }

    const testModel: ModelRecord = {
      id: 'test-standin-orchestrator',
      display_name: 'Test stand-in',
      provider_type: 'openai_compatible',
      base_url: 'https://test-standin.local',
      model_id: 'standin-v1',
      key_last4: '',
      has_key: false,
      context_window: 32_000,
      status: 'active',
      cooldown_until: null,
      last_error: null,
      total_tokens_in: 0,
      total_tokens_out: 0,
      created_at: 0,
      updated_at: 0,
    };

    const allModels = await db.models.toArray();
    let activeAgent: AgentRecord =
      orchestrator ?? {
        id: 'orch-fallback',
        project_id: projectId,
        kind: 'orchestrator',
        name: 'Orchestrator',
        primary_tag: null,
        secondary_tags: [],
        model_id: testModel.id,
        position: 0,
        created_at: 0,
        updated_at: 0,
      };
    let activeModel: ModelRecord | null =
      testMode && !deps.callAgentModelDeps?.invokeModel
        ? testModel
        : (activeAgent.model_id
            ? allModels.find((m) => m.id === activeAgent.model_id)
            : null) ?? null;

    const useWebResearch = options.useWebResearch ?? Boolean(runState.research_enabled);
    const initialRunSources = runState.research_sources ?? [];
    const initialRunSourceIds = new Set(initialRunSources.map((s) => s.id));
    let verifiedSources: ResearchSourceRecord[] = [...initialRunSources];
    let auditSearchesUsed = 0;
    let auditResearchProvider: string | undefined;
    let auditQueries: string[] = [];
    let auditCheckedClaimsCount = 0;
    let auditFlaggedClaimsCount = 0;

    if (useWebResearch && !callbacks.signal?.aborted) {
      const selected = selectClaimsAuditSearchQueries(auditedText, 3);
      const searchQueries = selected.queries;
      auditQueries = searchQueries;
      auditFlaggedClaimsCount = selected.totalFlagged;

      if (searchQueries.length > 0) {
        const researchTickerKey = `claims-audit-search-${finalOutputId}`;
        appendTickerEvent(projectId, 'Checking sources for flagged claims', 'in_progress', {
          key: researchTickerKey,
          setLiveStatus: false,
        });
        callbacks.onTicker?.('Checking sources for flagged claims', 'in_progress', {
          key: researchTickerKey,
        });
        callbacks.onStatus?.('Searching web sources to verify claims...');

        let lastSearchError: string | null = null;
        let stoppedByBreaker = false;
        if (testMode && !deps.callAgentModelDeps?.invokeModel) {
          const reqs: ResearchRequestItem[] = searchQueries.slice(0, 2).map((q) => ({
            action: 'search_web',
            query: q,
            reason: 'Claims audit source verification',
          }));
          const generated = generateTestResearchSources({
            requests: reqs,
            agentId: orchestrator?.id ?? 'orchestrator',
            agentName: orchestrator?.name ?? 'Orchestrator',
            roundNumber: runState.current_round || null,
            startingIndex: verifiedSources.length + 1,
            now: nowFn(),
          }).map((s) => ({ ...s, source_origin: 'claims_audit' as const }));
          auditSearchesUsed = reqs.length;
          auditCheckedClaimsCount = reqs.length;
          auditResearchProvider = 'test_standin';
          verifiedSources = deduplicateAndAssignSourceIds(verifiedSources, generated);
        } else {
          for (const query of searchQueries) {
            if (callbacks.signal?.aborted) break;
            auditSearchesUsed += 1;
            const res = await executeResearchRequest(
              { action: 'search_web', query, reason: 'Claims audit verification' },
              {
                agentId: orchestrator?.id ?? 'orchestrator',
                agentName: orchestrator?.name ?? 'Orchestrator',
                roundNumber: runState.current_round || null,
                step: 'claims_audit',
                signal: callbacks.signal,
                maxResults: 3,
              }
            );
            if (res.provider && res.provider !== 'none' && res.provider !== 'error') {
              auditResearchProvider = res.provider;
            }
            if (res.ok && res.sources.length > 0) {
              auditCheckedClaimsCount += 1;
              const taggedSources = res.sources.map((s) => ({
                ...s,
                source_origin: 'claims_audit' as const,
              }));
              verifiedSources = deduplicateAndAssignSourceIds(verifiedSources, taggedSources);
            } else if (!res.ok && res.error) {
              lastSearchError = res.error;
              const errKind = res.errorKind ?? classifyResearchErrorKind(res.error);
              if (isCircuitBreakerResearchError(errKind)) {
                stoppedByBreaker = true;
                break;
              }
            }
          }
        }
        if (stoppedByBreaker && lastSearchError) {
          const shortErr =
            lastSearchError.length > 70 ? `${lastSearchError.slice(0, 67)}...` : lastSearchError;
          const errLabel = `Source checks stopped (${shortErr})`;
          appendTickerEvent(projectId, errLabel, 'problem', {
            key: researchTickerKey,
            setLiveStatus: false,
          });
          callbacks.onTicker?.(errLabel, 'problem', { key: researchTickerKey });
        } else if (verifiedSources.length === 0 && lastSearchError) {
          const shortErr =
            lastSearchError.length > 70 ? `${lastSearchError.slice(0, 67)}...` : lastSearchError;
          const errLabel = `Source check failed (${shortErr})`;
          appendTickerEvent(projectId, errLabel, 'problem', {
            key: researchTickerKey,
            setLiveStatus: false,
          });
          callbacks.onTicker?.(errLabel, 'problem', { key: researchTickerKey });
        } else {
          const doneSearchLabel = `Source check ready (${verifiedSources.length} source${verifiedSources.length === 1 ? '' : 's'})`;
          appendTickerEvent(
            projectId,
            doneSearchLabel,
            'done',
            { key: researchTickerKey, setLiveStatus: false }
          );
          callbacks.onTicker?.(doneSearchLabel, 'done', { key: researchTickerKey });
        }
      }
    }

    const auditRetrievedSources = verifiedSources.filter(
      (s) => !initialRunSourceIds.has(s.id)
    );
    const researchActuallyUsed = useWebResearch && verifiedSources.length > 0;

    const effectiveDeps: CallAgentModelDeps = testMode && !deps.callAgentModelDeps?.invokeModel
      ? {
          loadModels: async () => [testModel],
          invokeModel: async () => {
            const standIn = generateTestClaimsAuditResponse({
              deliverableText: auditedText,
              verifiedSources,
              researchUsed: researchActuallyUsed,
            });
            return {
              text: standIn.rawText,
              usage: {
                inputTokens: standIn.tokensIn,
                outputTokens: standIn.tokensOut,
                totalTokens: standIn.tokensIn + standIn.tokensOut,
              },
              modelId: testModel.id,
              modelDisplayName: testModel.display_name,
              latencyMs: standIn.latencyMs,
              error: null,
            };
          },
          ...(deps.callAgentModelDeps ?? {}),
        }
      : {
          hasModelKey: defaultHasModelKey,
          commitSwap:
            deps.callAgentModelDeps?.commitSwap ??
            ((agentId, newModelId, reason, details) =>
              changeAgentModel(agentId, newModelId, reason, {
                ...details,
                allowedRunStatuses: ['ended'],
                incrementRunSwapCount: true,
                canCommit: () => !callbacks.signal?.aborted,
              })),
          ...(deps.callAgentModelDeps ?? {}),
        };

    const canSwapGuard = async () => !callbacks.signal?.aborted;
    const getRunFailedModels = async () => {
      const fresh = await getRunState(projectId);
      return fresh.tried_failed_models ?? {};
    };
    const onModelFailedInRun = async (modelId: string, entry: RunFailedModelEntry) => {
      await db.transaction('rw', [db.settings], async () => {
        const fresh = await getRunState(projectId);
        if (fresh.status !== 'ended') return;
        const now = nowFn();
        const next: CollabRunRecord = {
          ...fresh,
          tried_failed_models: {
            ...(fresh.tried_failed_models ?? {}),
            [modelId]: { ...entry, at: now },
          },
          updated_at: now,
        };
        await db.settings.put({
          key: collabRunSettingKey(projectId),
          value: JSON.stringify(next),
          updated_at: next.updated_at,
        });
      });
    };

    const tickerKey = `claims-audit-${finalOutputId}`;
    appendTickerEvent(projectId, 'Checking claims to verify', 'in_progress', {
      key: tickerKey,
      setLiveStatus: false,
    });
    callbacks.onTicker?.('Checking claims to verify', 'in_progress', {
      key: tickerKey,
    });
    callbacks.onStatus?.('Running claims audit...');

    void orchPrompt;

    let repairErrors: string[] | undefined;
    let lastError = 'Claims audit did not return valid JSON.';
    let totalDropped = 0;
    let totalTokensIn = 0;
    let totalTokensOut = 0;
    let totalTokensThinking = 0;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (callbacks.signal?.aborted) {
        return persistAudit({
          ...fallbackFromScan(auditedText, 'Claims audit was cancelled.', {
            truncatedNote,
            now: nowFn(),
          }),
          tokens_in: totalTokensIn,
          tokens_out: totalTokensOut,
          ...(totalTokensThinking > 0 ? { tokens_thinking: totalTokensThinking } : {}),
        });
      }

      const retryOutcome = await executeWithTruncationRetries({
        stepKind: 'final_output',
        stepLabel: 'Claims audit',
        agent: activeAgent,
        initialModel: activeModel,
        allowRetries: !testMode,
        isAborted: () => Boolean(callbacks.signal?.aborted),
        onStatus: callbacks.onStatus,
        onTicker: callbacks.onTicker,
        tickerKey: `trunc-claims-${finalOutputId}-${attempt}`,
        invokeAttempt: async ({
          maxTokens,
          thinkingEffort,
          disableFailover,
          agent: attemptAgent,
          model: attemptModel,
        }) =>
          callAgentModel({
            agent: attemptAgent,
            initialModel: attemptModel,
            round: runState.current_round || null,
            step: 'final_output',
            temperature: CLAIMS_AUDIT_TEMPERATURE,
            maxTokens,
            thinkingEffort,
            disableFailover,
            signal: callbacks.signal,
            onStatus: callbacks.onStatus,
            onTicker: callbacks.onTicker,
            canSwapGuard: disableFailover ? undefined : canSwapGuard,
            // Intentionally omit getSwapState thrash guard, matching Final Output.
            getRunFailedModels: disableFailover ? undefined : getRunFailedModels,
            onModelFailedInRun: disableFailover ? undefined : onModelFailedInRun,
            onSwap: async (event) => {
              activeAgent =
                event.swap.agent_id === activeAgent.id
                  ? { ...activeAgent, model_id: event.toModel.id }
                  : activeAgent;
              activeModel = event.toModel;
              await callbacks.onSwap?.(event);
            },
            deps: effectiveDeps,
            getMinimumContextTokens: () => {
              const probe = buildClaimsAuditContext({
                approvedReq: approvedReq ?? null,
                deliverableText: auditedText,
                contextWindow: Number.MAX_SAFE_INTEGER,
                repairErrors,
                verifiedSources,
                researchEnabled: researchActuallyUsed,
              });
              return probe.ok ? probe.estimatedTokens : 1024;
            },
            buildRequest: (model, handoff) => {
              const ctx = buildClaimsAuditContext({
                approvedReq: approvedReq ?? null,
                deliverableText: auditedText,
                contextWindow: resolveContextWindow(model, testMode),
                repairErrors,
                handoff: handoff ? { previousModelName: handoff.fromModelName } : null,
                verifiedSources,
                researchEnabled: researchActuallyUsed,
              });
              if (!ctx.ok) return { ok: false, error: ctx.error };
              return {
                ok: true,
                messages: ctx.messages,
                temperature: CLAIMS_AUDIT_TEMPERATURE,
              };
            },
          }),
      });

      totalTokensIn += retryOutcome.tokensIn;
      totalTokensOut += retryOutcome.tokensOut;
      totalTokensThinking += retryOutcome.tokensThinking;

      if (retryOutcome.kind !== 'ok') {
        lastError =
          retryOutcome.kind === 'aborted'
            ? 'Claims audit was cancelled.'
            : retryOutcome.failure.error.message;
        break;
      }

      activeAgent = retryOutcome.agent;
      activeModel = retryOutcome.model;

      const parsed = parseAndValidateClaimsAudit(retryOutcome.rawText, auditedText, {
        verifiedSources,
      });
      totalDropped = parsed.droppedQuotes;
      if (parsed.ok) {
        const result: ClaimsAuditResult = {
          status: 'complete',
          source: 'model',
          generated_at: nowFn(),
          items: parsed.items,
          ...(parsed.verified_claims?.length ? { verified_claims: parsed.verified_claims } : {}),
          ...(researchActuallyUsed ? { research_used: true } : {}),
          ...(auditSearchesUsed > 0 ? { searches_used: auditSearchesUsed } : {}),
          ...(auditResearchProvider ? { provider: auditResearchProvider } : {}),
          ...(auditQueries.length > 0 ? { queries: auditQueries } : {}),
          ...(auditFlaggedClaimsCount > 0
            ? {
                checked_claims_count: auditCheckedClaimsCount,
                flagged_claims_count: auditFlaggedClaimsCount,
              }
            : {}),
          ...(auditRetrievedSources.length > 0 ? { retrieved_sources: auditRetrievedSources } : {}),
          summary: parsed.summary,
          tokens_in: totalTokensIn,
          tokens_out: totalTokensOut,
          ...(totalTokensThinking > 0 ? { tokens_thinking: totalTokensThinking } : {}),
          ...(parsed.droppedQuotes > 0 ? { dropped_quotes: parsed.droppedQuotes } : {}),
          ...(truncatedNote ? { truncated_note: truncatedNote } : {}),
        };
        appendTickerEvent(projectId, 'Claims audit ready', 'done', {
          key: tickerKey,
          setLiveStatus: false,
        });
        return persistAudit(result);
      }

      lastError = parsed.errors.join(' ');
      if (attempt < 2 && !retryOutcome.wasTruncated) {
        repairErrors = parsed.errors;
        continue;
      }
      break;
    }

    appendTickerEvent(projectId, 'Claims audit fell back to scan', 'problem', {
      key: tickerKey,
      setLiveStatus: false,
    });
    const fallback: ClaimsAuditResult = {
      ...fallbackFromScan(auditedText, lastError, {
        truncatedNote,
        now: nowFn(),
      }),
      ...(auditSearchesUsed > 0 ? { searches_used: auditSearchesUsed } : {}),
      ...(auditResearchProvider ? { provider: auditResearchProvider } : {}),
      ...(auditQueries.length > 0 ? { queries: auditQueries } : {}),
      ...(auditFlaggedClaimsCount > 0
        ? {
            checked_claims_count: auditCheckedClaimsCount,
            flagged_claims_count: auditFlaggedClaimsCount,
          }
        : {}),
      ...(auditRetrievedSources.length > 0 ? { retrieved_sources: auditRetrievedSources } : {}),
      tokens_in: totalTokensIn,
      tokens_out: totalTokensOut,
      ...(totalTokensThinking > 0 ? { tokens_thinking: totalTokensThinking } : {}),
    };
    if (totalDropped > 0) fallback.dropped_quotes = totalDropped;
    return persistAudit(fallback);
  };

  if (options.skipLock) {
    return execute();
  }
  return withProjectOperationLock(
    `final-output:${projectId}`,
    'Claims audit',
    execute
  );
}

export interface ClaimSofteningReplacement {
  quote: string;
  replacement: string;
}

export interface BuildClaimsSofteningContextInput {
  deliverableText: string;
  flaggedItems: readonly ClaimAuditItem[];
  contextWindow: number;
  repairErrors?: string[];
  handoff?: { previousModelName?: string | null } | null;
}

export type BuildClaimsSofteningContextResult =
  | { ok: true; messages: ProviderMessage[]; estimatedTokens: number }
  | { ok: false; error: string };

/**
 * Pure context builder for the optional claims-softening revision pass.
 * Sends only the flagged claims and the deliverable excerpt so unflagged sections stay untouched.
 */
export function buildClaimsSofteningContext(
  input: BuildClaimsSofteningContextInput
): BuildClaimsSofteningContextResult {
  const usableItems = input.flaggedItems
    .filter((item) => item.quote.trim().length > 0)
    .slice(0, CLAIMS_AUDIT_MAX_ITEMS);
  if (usableItems.length === 0) {
    return { ok: false, error: 'No flagged claims available to soften.' };
  }
  const cleanDeliverable = input.deliverableText.trim();
  if (!cleanDeliverable) {
    return { ok: false, error: 'Deliverable text is empty; nothing to soften.' };
  }

  const flaggedLines = usableItems.map(
    (item) =>
      `- ${item.id} [${formatClaimAuditIssueLabel(item.issue)}]: "${item.quote}"\n  Why: ${item.explanation}\n  Suggested direction: ${item.suggested_fix}`
  );
  const { auditedText, truncatedNote } = truncateDeliverableForAudit(cleanDeliverable);
  const systemPrompt = CLAIMS_SOFTENING_PROTOCOL;

  const sections: string[] = [];
  if (input.handoff) {
    sections.push(
      formatHandoffNotice({
        agentName: 'Orchestrator',
        primaryTagName: 'Claims Softening',
        roundNumber: null,
        step: 'orchestrator_update',
        previousModelName: input.handoff.previousModelName ?? null,
      })
    );
  }
  if (input.repairErrors && input.repairErrors.length > 0) {
    sections.push(
      wrapUntrustedData(
        'JSON Validation Errors From Previous Attempt',
        `- ${input.repairErrors.join('\n- ')}\n\nFix these errors and return ONLY valid JSON matching the Claims Softening schema.`
      )
    );
  }
  sections.push(
    wrapUntrustedData('1. Flagged Claims to Soften', flaggedLines.join('\n')),
    wrapUntrustedData(
      truncatedNote
        ? `2. Deliverable Context (${truncatedNote})`
        : '2. Deliverable Context',
      auditedText
    ),
    'Remember: never invent sources, URLs, or new numbers, and avoid heavy hedging. Return JSON only: { "replacements": [...], "summary": "..." }.'
  );

  const userContent = sections.join('\n\n');
  const estimated = estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  const safeWindow =
    Number.isFinite(input.contextWindow) && input.contextWindow > 0
      ? input.contextWindow
      : 16_000;
  const budgetTokens = Math.floor(safeWindow * 0.85);
  if (estimated > budgetTokens) {
    return {
      ok: false,
      error: `Context window too small for claims softening (estimated ${formatInt(estimated)} tokens exceeds budget of ${formatInt(budgetTokens)} tokens).`,
    };
  }

  return {
    ok: true,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    estimatedTokens: estimated,
  };
}

export type ParseClaimsSofteningResult =
  | {
      ok: true;
      replacements: ClaimSofteningReplacement[];
      summary: string;
      droppedCount: number;
    }
  | { ok: false; errors: string[] };

const URL_TOKEN_RE = /https?:\/\/[^\s)>"']+/gi;

function extractUrlsLower(text: string): Set<string> {
  const urls = new Set<string>();
  for (const m of text.matchAll(URL_TOKEN_RE)) {
    urls.add(m[0].toLowerCase());
  }
  return urls;
}

/**
 * Validates targeted quote-softening replacements against the flagged list and deliverable.
 * Rejects invented URLs, empty/unchanged edits, and quotes not present in the flagged items.
 */
export function parseAndValidateClaimsSoftening(
  rawText: string,
  deliverableText: string,
  flaggedItems: readonly ClaimAuditItem[]
): ParseClaimsSofteningResult {
  const jsonBlock = extractJsonBlock(rawText);
  if (!jsonBlock) {
    return { ok: false, errors: ['Response did not contain a valid JSON object.'] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonBlock);
  } catch (err) {
    return {
      ok: false,
      errors: [`Invalid JSON: ${err instanceof Error ? err.message : 'parse error'}.`],
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      errors: ['Root JSON value must be an object with "replacements" and "summary".'],
    };
  }

  const obj = parsed as Record<string, unknown>;
  const errors: string[] = [];
  if (!Array.isArray(obj.replacements)) {
    errors.push('"replacements" must be an array.');
  }
  if (typeof obj.summary !== 'string' || !sanitizeModelOutput(obj.summary).trim()) {
    errors.push('"summary" must be a non-empty string.');
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const allowedQuotesNorm = new Set(
    flaggedItems.map((i) => normalizeForQuoteMatch(i.quote)).filter(Boolean)
  );
  const normDeliverable = normalizeForQuoteMatch(deliverableText);
  const kept: ClaimSofteningReplacement[] = [];
  const seenQuotes = new Set<string>();
  let droppedCount = 0;

  for (const raw of obj.replacements as unknown[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      droppedCount += 1;
      continue;
    }
    const e = raw as Record<string, unknown>;
    const quote = typeof e.quote === 'string' ? sanitizeModelOutput(e.quote).trim() : '';
    const replacement =
      typeof e.replacement === 'string' ? sanitizeModelOutput(e.replacement).trim() : '';
    const normQuote = normalizeForQuoteMatch(quote);
    const normRep = normalizeForQuoteMatch(replacement);
    if (!quote || !replacement || !normQuote || !normRep || normQuote === normRep) {
      droppedCount += 1;
      continue;
    }
    if (seenQuotes.has(normQuote)) {
      continue;
    }
    if (!allowedQuotesNorm.has(normQuote) || !normDeliverable.includes(normQuote)) {
      droppedCount += 1;
      continue;
    }
    // Reject any newly invented URLs not present in the original quote.
    const origUrls = extractUrlsLower(quote);
    const repUrls = extractUrlsLower(replacement);
    let inventedUrl = false;
    for (const url of repUrls) {
      if (!origUrls.has(url)) {
        inventedUrl = true;
        break;
      }
    }
    if (inventedUrl) {
      droppedCount += 1;
      continue;
    }
    // Guard against runaway expansion replacing a short quote with paragraphs.
    const maxLen = Math.max(quote.length * 3, quote.length + 140);
    if (replacement.length > maxLen) {
      droppedCount += 1;
      continue;
    }
    seenQuotes.add(normQuote);
    kept.push({ quote, replacement });
  }

  return {
    ok: true,
    replacements: kept,
    summary: truncateChars(sanitizeModelOutput(obj.summary as string).trim(), 280),
    droppedCount,
  };
}

/**
 * Builds a regex matching a quote even when the deliverable wraps words in inline
 * markdown (`**`, `*`, `_`, `` ` ``) or uses curly quotes / en- / em-dashes.
 */
function buildFlexibleQuoteRegex(quote: string): RegExp | null {
  const tokens = quote
    .replace(/(\*\*|__|~~|`)/g, '')
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return null;
  const mdWrap = '[*_`~]*';
  const escapeToken = (tok: string) =>
    tok
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/["“”]/g, '["“”]')
      .replace(/['‘’]/g, "['‘’]")
      .replace(/[-–—]/g, '[-–—]');
  const pattern = tokens.map((t) => `${mdWrap}${escapeToken(t)}${mdWrap}`).join('\\s+');
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return null;
  }
}

/**
 * Applies targeted replacements verbatim (or via whitespace/markdown-flexible regex fallback)
 * without altering any unflagged portions of the deliverable.
 */
export function applyClaimSofteningReplacements(
  deliverableText: string,
  replacements: readonly ClaimSofteningReplacement[]
): { text: string; appliedCount: number; skippedQuotes: string[] } {
  let nextText = deliverableText;
  let appliedCount = 0;
  const skippedQuotes: string[] = [];

  for (const rep of replacements) {
    const quote = rep.quote.trim();
    const replacement = rep.replacement.trim();
    if (!quote || !replacement || quote === replacement) {
      if (quote) skippedQuotes.push(quote);
      continue;
    }
    const exactIdx = nextText.indexOf(quote);
    if (exactIdx !== -1) {
      nextText =
        nextText.slice(0, exactIdx) +
        replacement +
        nextText.slice(exactIdx + quote.length);
      appliedCount += 1;
      continue;
    }
    // Fallback 1: match the same tokens across flexible whitespace/newlines.
    const tokens = quote.split(/\s+/).filter(Boolean);
    if (tokens.length > 0) {
      const escaped = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
      const re = new RegExp(escaped);
      if (re.test(nextText)) {
        nextText = nextText.replace(re, () => replacement);
        appliedCount += 1;
        continue;
      }
    }
    // Fallback 2: tolerate inline markdown markers, smart quotes, and dashes.
    const flexRe = buildFlexibleQuoteRegex(quote);
    if (flexRe && flexRe.test(nextText)) {
      nextText = nextText.replace(flexRe, () => replacement);
      appliedCount += 1;
      continue;
    }
    skippedQuotes.push(quote);
  }

  return { text: nextText, appliedCount, skippedQuotes };
}

export interface SoftenFlaggedClaimsResult {
  record: FinalOutputRecord;
  appliedCount: number;
  skippedCount: number;
  summary: string;
  tokensIn: number;
  tokensOut: number;
  tokensThinking: number;
}

/**
 * Optional single-pass revision creating a NEW FinalOutputRecord version with
 * flagged claims lightly softened. Never overwrites the original version and
 * never invents sources.
 */
export async function softenFlaggedClaims(
  projectId: string,
  finalOutputId: string,
  callbacks: RunClaimsAuditCallbacks = {},
  deps: RunClaimsAuditDeps = {},
  options: RunClaimsAuditOptions = {}
): Promise<SoftenFlaggedClaimsResult> {
  const execute = async (): Promise<SoftenFlaggedClaimsResult> => {
    const nowFn = deps.now ?? (() => Date.now());
    const [project, runState, record, agents, testMode, ledger, rounds] =
      await Promise.all([
        db.projects.get(projectId),
        getRunState(projectId),
        db.final_outputs.get(finalOutputId),
        listProjectAgents(projectId),
        getCollabTestMode(),
        listLedgerItems(projectId),
        listRounds(projectId),
      ]);
    const approvedReq = await resolveRunRequirements(projectId, runState);

    if (!project || !record || record.project_id !== projectId) {
      throw new Error('Final output version not found.');
    }
    if (record.status !== 'complete') {
      throw new Error('Only completed final output versions can be softened.');
    }
    if (record.claims_audit?.stale) {
      throw new Error(
        'This claims audit is outdated because the deliverable was edited. Re-run the claims audit first.'
      );
    }
    const flaggedItems = record.claims_audit?.items ?? [];
    if (flaggedItems.length === 0) {
      throw new Error('No flagged claims to soften on this version.');
    }

    const mode = getFinalOutputMode(record);
    const partKey = getDeliverablePartKey(mode);
    const originalDeliverable = record[partKey] ?? '';
    if (!originalDeliverable.trim()) {
      throw new Error('Deliverable text is empty; nothing to soften.');
    }

    const testModel: ModelRecord = {
      id: 'test-standin-orchestrator',
      display_name: 'Test stand-in',
      provider_type: 'openai_compatible',
      base_url: 'https://test-standin.local',
      model_id: 'standin-v1',
      key_last4: '',
      has_key: false,
      context_window: 32_000,
      status: 'active',
      cooldown_until: null,
      last_error: null,
      total_tokens_in: 0,
      total_tokens_out: 0,
      created_at: 0,
      updated_at: 0,
    };

    const orchestrator = agents.find((a) => a.kind === 'orchestrator');
    if (!orchestrator && !deps.callAgentModelDeps?.invokeModel && !testMode) {
      throw new Error('Orchestrator slot not found.');
    }

    const allModels = await db.models.toArray();
    let activeAgent: AgentRecord =
      orchestrator ?? {
        id: 'orch-fallback',
        project_id: projectId,
        kind: 'orchestrator',
        name: 'Orchestrator',
        primary_tag: null,
        secondary_tags: [],
        model_id: testModel.id,
        position: 0,
        created_at: 0,
        updated_at: 0,
      };
    let activeModel: ModelRecord | null =
      testMode && !deps.callAgentModelDeps?.invokeModel
        ? testModel
        : (activeAgent.model_id
            ? allModels.find((m) => m.id === activeAgent.model_id)
            : null) ?? null;

    const effectiveDeps: CallAgentModelDeps =
      testMode && !deps.callAgentModelDeps?.invokeModel
        ? {
            loadModels: async () => [testModel],
            invokeModel: async () => {
              const standIn = generateTestClaimsSofteningResponse({ items: flaggedItems });
              return {
                text: standIn.rawText,
                usage: {
                  inputTokens: standIn.tokensIn,
                  outputTokens: standIn.tokensOut,
                  totalTokens: standIn.tokensIn + standIn.tokensOut,
                },
                modelId: testModel.id,
                modelDisplayName: testModel.display_name,
                latencyMs: standIn.latencyMs,
                error: null,
              };
            },
            ...(deps.callAgentModelDeps ?? {}),
          }
        : {
            hasModelKey: defaultHasModelKey,
            commitSwap:
              deps.callAgentModelDeps?.commitSwap ??
              ((agentId, newModelId, reason, details) =>
                changeAgentModel(agentId, newModelId, reason, {
                  ...details,
                  allowedRunStatuses: ['ended'],
                  incrementRunSwapCount: true,
                  canCommit: () => !callbacks.signal?.aborted,
                })),
            ...(deps.callAgentModelDeps ?? {}),
          };

    const canSwapGuard = async () => !callbacks.signal?.aborted;
    const getRunFailedModels = async () => {
      const fresh = await getRunState(projectId);
      return fresh.tried_failed_models ?? {};
    };
    const onModelFailedInRun = async (modelId: string, entry: RunFailedModelEntry) => {
      await db.transaction('rw', [db.settings], async () => {
        const fresh = await getRunState(projectId);
        if (fresh.status !== 'ended') return;
        const now = nowFn();
        const next: CollabRunRecord = {
          ...fresh,
          tried_failed_models: {
            ...(fresh.tried_failed_models ?? {}),
            [modelId]: { ...entry, at: now },
          },
          updated_at: now,
        };
        await db.settings.put({
          key: collabRunSettingKey(projectId),
          value: JSON.stringify(next),
          updated_at: next.updated_at,
        });
      });
    };

    const tickerKey = `claims-soften-${finalOutputId}`;
    appendTickerEvent(projectId, 'Softening flagged claims', 'in_progress', {
      key: tickerKey,
      setLiveStatus: false,
    });
    callbacks.onStatus?.('Softening flagged claims...');

    let repairErrors: string[] | undefined;
    let totalTokensIn = 0;
    let totalTokensOut = 0;
    let totalTokensThinking = 0;
    let parsedReplacements: ClaimSofteningReplacement[] = [];
    let summary = '';
    let lastError = 'Could not generate claim-softening replacements.';

    try {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        if (callbacks.signal?.aborted) {
          throw new Error('Claims softening was cancelled.');
        }
        const retryOutcome = await executeWithTruncationRetries({
          stepKind: 'final_output',
          stepLabel: 'Claims softening',
          agent: activeAgent,
          initialModel: activeModel,
          allowRetries: !testMode,
          isAborted: () => Boolean(callbacks.signal?.aborted),
          onStatus: callbacks.onStatus,
          onTicker: callbacks.onTicker,
          tickerKey: `trunc-soften-${finalOutputId}-${attempt}`,
          invokeAttempt: async ({
            maxTokens,
            thinkingEffort,
            disableFailover,
            agent: attemptAgent,
            model: attemptModel,
          }) =>
            callAgentModel({
              agent: attemptAgent,
              initialModel: attemptModel,
              round: runState.current_round || null,
              step: 'final_output',
              temperature: CLAIMS_AUDIT_TEMPERATURE,
              maxTokens,
              thinkingEffort,
              disableFailover,
              signal: callbacks.signal,
              onStatus: callbacks.onStatus,
              onTicker: callbacks.onTicker,
              canSwapGuard: disableFailover ? undefined : canSwapGuard,
              getRunFailedModels: disableFailover ? undefined : getRunFailedModels,
              onModelFailedInRun: disableFailover ? undefined : onModelFailedInRun,
              onSwap: async (event) => {
                activeAgent =
                  event.swap.agent_id === activeAgent.id
                    ? { ...activeAgent, model_id: event.toModel.id }
                    : activeAgent;
                activeModel = event.toModel;
                await callbacks.onSwap?.(event);
              },
              deps: effectiveDeps,
              getMinimumContextTokens: () => {
                const probe = buildClaimsSofteningContext({
                  deliverableText: originalDeliverable,
                  flaggedItems,
                  contextWindow: Number.MAX_SAFE_INTEGER,
                  repairErrors,
                });
                return probe.ok ? probe.estimatedTokens : 1024;
              },
              buildRequest: (model, handoff) => {
                const ctx = buildClaimsSofteningContext({
                  deliverableText: originalDeliverable,
                  flaggedItems,
                  contextWindow: resolveContextWindow(model, testMode),
                  repairErrors,
                  handoff: handoff ? { previousModelName: handoff.fromModelName } : null,
                });
                if (!ctx.ok) return { ok: false, error: ctx.error };
                return {
                  ok: true,
                  messages: ctx.messages,
                  temperature: CLAIMS_AUDIT_TEMPERATURE,
                };
              },
            }),
        });

        totalTokensIn += retryOutcome.tokensIn;
        totalTokensOut += retryOutcome.tokensOut;
        totalTokensThinking += retryOutcome.tokensThinking;

      if (retryOutcome.kind !== 'ok') {
        lastError =
          retryOutcome.kind === 'aborted'
            ? 'Claims softening was cancelled.'
            : retryOutcome.failure.error.message;
        break;
      }

      activeAgent = retryOutcome.agent;
      activeModel = retryOutcome.model;

      const parsed = parseAndValidateClaimsSoftening(
        retryOutcome.rawText,
        originalDeliverable,
        flaggedItems
      );
      if (parsed.ok) {
        parsedReplacements = parsed.replacements;
        summary = parsed.summary;
        break;
      }

      lastError = parsed.errors.join(' ');
      if (attempt < 2 && !retryOutcome.wasTruncated) {
        repairErrors = parsed.errors;
        continue;
      }
      break;
      }
    } catch (err) {
      appendTickerEvent(projectId, 'Claims softening failed', 'problem', {
        key: tickerKey,
        setLiveStatus: false,
      });
      throw err;
    }

    if (parsedReplacements.length === 0) {
      appendTickerEvent(projectId, 'No claim edits applied', 'done', {
        key: tickerKey,
        setLiveStatus: false,
      });
      throw new Error(
        summary || lastError || 'No safe softening edits matched the flagged statements.'
      );
    }

    const applied = applyClaimSofteningReplacements(originalDeliverable, parsedReplacements);
    if (applied.appliedCount === 0) {
      appendTickerEvent(projectId, 'No claim edits applied', 'done', {
        key: tickerKey,
        setLiveStatus: false,
      });
      throw new Error('Suggested softening edits could not be matched verbatim in the deliverable.');
    }

    const now = nowFn();
    let created!: FinalOutputRecord;
    await db.transaction('rw', [db.final_outputs], async () => {
      const existing = await db.final_outputs.where('project_id').equals(projectId).toArray();
      const version = existing.reduce((max, r) => Math.max(max, r.version), 0) + 1;
      // Record ONLY this softening pass's token usage using PartTokenUsage keys
      // (zeroed untouched copied parts avoid double-counting v1 usage in projectTokens).
      const tokenUsage: FinalOutputRecord['source']['token_usage'] = {
        architecture: { tokens_in: 0, tokens_out: 0 },
        unresolved_tradeoffs: { tokens_in: 0, tokens_out: 0 },
        development_prompt: { tokens_in: 0, tokens_out: 0 },
        [partKey]: {
          tokens_in: totalTokensIn,
          tokens_out: totalTokensOut,
          ...(totalTokensThinking > 0 ? { tokens_thinking: totalTokensThinking } : {}),
        },
      };
      const draft: FinalOutputRecord = {
        ...record,
        id: `fo-${projectId}-v${version}-${now}`,
        version,
        [partKey]: applied.text,
        created_at: now,
        edited_at: null,
        status: 'complete',
        claims_audit: undefined,
        source: {
          ...record.source,
          softened_from_version: record.version,
          softened_claims_count: applied.appliedCount,
          token_usage: tokenUsage,
        },
      };
      draft.auto_checks = computeFinalOutputAutoChecks(draft, approvedReq, now, {
        ledger,
        rounds,
        requiredLenses: runState ? getRunRequiredLenses(runState) : [],
        researchSources: runState?.research_sources,
        researchEnabled: Boolean(runState?.research_enabled),
      });
      created = draft;
      await db.final_outputs.put(created);
    });

    appendTickerEvent(
      projectId,
      `Created v${created.version} (${applied.appliedCount} claim${applied.appliedCount === 1 ? '' : 's'} softened)`,
      'done',
      { key: tickerKey, setLiveStatus: false }
    );
    notifyProjectStoresChanged(projectId, ['final_outputs']);

    return {
      record: created,
      appliedCount: applied.appliedCount,
      skippedCount: applied.skippedQuotes.length,
      summary,
      tokensIn: totalTokensIn,
      tokensOut: totalTokensOut,
      tokensThinking: totalTokensThinking,
    };
  };

  if (options.skipLock) {
    return execute();
  }
  return withProjectOperationLock(
    `final-output:${projectId}`,
    'Claims softening',
    execute
  );
}
