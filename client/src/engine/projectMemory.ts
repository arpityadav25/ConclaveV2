import {
  collabRunSettingKey,
  db,
  getSetting,
  projectMemorySettingKey,
  setSetting,
} from '@/db';
import type {
  ClaimAuditItem,
  CollabRunRecord,
  FinalOutputRecord,
  LedgerItemRecord,
  ProjectMemoryAuthor,
  ProjectMemoryRecord,
  RequirementRecord,
  RoundRecord,
} from '@/db/types';
import { callModel } from '@/providers';
import type { CallModelResult, ProviderMessage } from '@/providers/types';
import { getModelKey, isVaultUnlocked } from '@/vault';
import { isAgentModelReady } from './failover';
import { sanitizeModelOutput } from './untrusted';

export const PROJECT_MEMORY_WORD_LIMIT = 400;
export const PRIOR_RUN_MEMORY_LABEL = 'Prior Run Memory (non-binding context)';

export function countBriefWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function trimBriefToWordLimit(
  text: string,
  maxWords: number = PROJECT_MEMORY_WORD_LIMIT
): string {
  const normalized = text
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!normalized) return '';
  const words = normalized.split(/\s+/);
  if (words.length <= maxWords) return normalized;

  // Preserve line breaks while truncating cleanly at maxWords
  let seen = 0;
  const outLines: string[] = [];
  for (const rawLine of normalized.split('\n')) {
    const lineWords = rawLine.trim() ? rawLine.trim().split(/\s+/) : [];
    if (lineWords.length === 0) {
      if (outLines.length > 0 && outLines[outLines.length - 1] !== '') {
        outLines.push('');
      }
      continue;
    }
    if (seen + lineWords.length <= maxWords) {
      outLines.push(rawLine.trim());
      seen += lineWords.length;
    } else {
      const remaining = Math.max(0, maxWords - seen);
      if (remaining > 0) {
        outLines.push(`${lineWords.slice(0, remaining).join(' ')}...`);
      }
      break;
    }
  }
  return outLines.join('\n').trim();
}

function parseProjectMemoryRecord(
  projectId: string,
  raw: string | null | undefined
): ProjectMemoryRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ProjectMemoryRecord>;
    if (!parsed || typeof parsed.brief !== 'string') return null;
    const now = Date.now();
    return {
      project_id: projectId,
      brief: parsed.brief,
      source_run_ended_at:
        typeof parsed.source_run_ended_at === 'number' ? parsed.source_run_ended_at : null,
      source_end_reason: parsed.source_end_reason ?? null,
      source_requirements_id:
        typeof parsed.source_requirements_id === 'string'
          ? parsed.source_requirements_id
          : null,
      source_requirements_version:
        typeof parsed.source_requirements_version === 'number'
          ? parsed.source_requirements_version
          : null,
      prev_source_requirements_id:
        typeof parsed.prev_source_requirements_id === 'string'
          ? parsed.prev_source_requirements_id
          : null,
      source_rounds: typeof parsed.source_rounds === 'number' ? parsed.source_rounds : 0,
      generated_by:
        parsed.generated_by === 'orchestrator' ||
        parsed.generated_by === 'fallback' ||
        parsed.generated_by === 'user'
          ? parsed.generated_by
          : 'fallback',
      created_at: typeof parsed.created_at === 'number' ? parsed.created_at : now,
      updated_at: typeof parsed.updated_at === 'number' ? parsed.updated_at : now,
    };
  } catch {
    return null;
  }
}

export async function getProjectMemory(
  projectId: string
): Promise<ProjectMemoryRecord | null> {
  const raw = await getSetting(projectMemorySettingKey(projectId));
  return parseProjectMemoryRecord(projectId, raw);
}

export async function saveProjectMemory(
  projectId: string,
  brief: string,
  actor: ProjectMemoryAuthor = 'user',
  meta?: Partial<
    Pick<
      ProjectMemoryRecord,
      | 'source_run_ended_at'
      | 'source_end_reason'
      | 'source_requirements_id'
      | 'source_requirements_version'
      | 'prev_source_requirements_id'
      | 'source_rounds'
    >
  >
): Promise<ProjectMemoryRecord> {
  const trimmed = brief.replace(/\r\n/g, '\n').trim();
  if (!trimmed) {
    throw new Error('Project memory brief cannot be empty. Use Clear to remove it.');
  }
  const existing = await getProjectMemory(projectId);
  const now = Date.now();
  const record: ProjectMemoryRecord = {
    project_id: projectId,
    brief: trimBriefToWordLimit(trimmed, PROJECT_MEMORY_WORD_LIMIT),
    source_run_ended_at:
      meta?.source_run_ended_at !== undefined
        ? meta.source_run_ended_at
        : (existing?.source_run_ended_at ?? null),
    source_end_reason:
      meta?.source_end_reason !== undefined
        ? meta.source_end_reason
        : (existing?.source_end_reason ?? null),
    source_requirements_id:
      meta?.source_requirements_id !== undefined
        ? meta.source_requirements_id
        : (existing?.source_requirements_id ?? null),
    source_requirements_version:
      meta?.source_requirements_version !== undefined
        ? meta.source_requirements_version
        : (existing?.source_requirements_version ?? null),
    prev_source_requirements_id:
      meta?.prev_source_requirements_id !== undefined
        ? meta.prev_source_requirements_id
        : (existing?.prev_source_requirements_id ?? null),
    source_rounds:
      meta?.source_rounds !== undefined
        ? meta.source_rounds
        : (existing?.source_rounds ?? 0),
    generated_by: actor,
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };
  await setSetting(projectMemorySettingKey(projectId), JSON.stringify(record));
  return record;
}

export async function clearProjectMemory(projectId: string): Promise<void> {
  await db.settings.delete(projectMemorySettingKey(projectId));
}

function oneLine(text: string, maxLen = 140): string {
  const flat = sanitizeModelOutput(text).replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, maxLen - 3).trimEnd()}...`;
}

function normalizeSet(items: string[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const item of items ?? []) {
    const clean = item.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    map.set(clean.toLowerCase(), clean);
  }
  return map;
}

/**
 * Summarizes meaningful changes between two requirements versions so the rolling
 * brief calls out what shifted when a user switches or revises requirements.
 */
export function computeRequirementsDiffLines(
  prevReq: RequirementRecord | null | undefined,
  currReq: RequirementRecord | null | undefined
): string[] {
  if (!currReq) return [];
  if (!prevReq) return [];
  if (prevReq.id === currReq.id) return [];

  const lines: string[] = [
    `Switched requirements from v${prevReq.version} to v${currReq.version}.`,
  ];

  const prevObj = prevReq.content.project_overview?.objective?.trim() ?? '';
  const currObj = currReq.content.project_overview?.objective?.trim() ?? '';
  if (prevObj !== currObj && currObj) {
    lines.push(`Objective updated: ${oneLine(currObj, 110)}`);
  }

  const prevDeliv = prevReq.content.final_output?.deliverable?.trim() ?? '';
  const currDeliv = currReq.content.final_output?.deliverable?.trim() ?? '';
  if (prevDeliv !== currDeliv && currDeliv) {
    lines.push(`Deliverable updated: ${oneLine(currDeliv, 100)}`);
  }

  const prevFr = normalizeSet(prevReq.content.functional_requirements);
  const currFr = normalizeSet(currReq.content.functional_requirements);
  const addedFr = Array.from(currFr.entries())
    .filter(([k]) => !prevFr.has(k))
    .map(([, v]) => oneLine(v, 90));
  const removedFr = Array.from(prevFr.entries())
    .filter(([k]) => !currFr.has(k))
    .map(([, v]) => oneLine(v, 90));
  if (addedFr.length > 0) {
    lines.push(
      `Added requirements (${addedFr.length}): ${addedFr.slice(0, 3).join('; ')}`
    );
  }
  if (removedFr.length > 0) {
    lines.push(
      `Removed requirements (${removedFr.length}): ${removedFr.slice(0, 2).join('; ')}`
    );
  }

  const prevCon = normalizeSet(prevReq.content.constraints);
  const currCon = normalizeSet(currReq.content.constraints);
  const addedCon = Array.from(currCon.entries())
    .filter(([k]) => !prevCon.has(k))
    .map(([, v]) => oneLine(v, 90));
  const removedCon = Array.from(prevCon.entries())
    .filter(([k]) => !currCon.has(k))
    .map(([, v]) => oneLine(v, 90));
  if (addedCon.length > 0) {
    lines.push(`Added constraints (${addedCon.length}): ${addedCon.slice(0, 2).join('; ')}`);
  }
  if (removedCon.length > 0) {
    lines.push(
      `Removed constraints (${removedCon.length}): ${removedCon.slice(0, 2).join('; ')}`
    );
  }

  if (lines.length === 1) {
    lines.push('No major objective, functional, or constraint changes detected.');
  }

  return lines.slice(0, 6);
}

function collectFlaggedClaims(outputs: FinalOutputRecord[]): ClaimAuditItem[] {
  const withAudit = outputs
    .filter((o) => o.claims_audit && Array.isArray(o.claims_audit.items))
    .sort(
      (a, b) =>
        (b.claims_audit?.generated_at ?? 0) - (a.claims_audit?.generated_at ?? 0) ||
        b.version - a.version
    );
  if (withAudit.length === 0) return [];
  const latest = withAudit[0].claims_audit!;
  return latest.items.slice(0, 6);
}

export interface BuildDeterministicBriefInput {
  runState: CollabRunRecord;
  ledger: LedgerItemRecord[];
  rounds: RoundRecord[];
  finalOutputs: FinalOutputRecord[];
  currentReq: RequirementRecord | null;
  previousReq?: RequirementRecord | null;
  previousMemory?: ProjectMemoryRecord | null;
}

export function buildDeterministicProjectMemoryBrief(
  input: BuildDeterministicBriefInput
): string {
  const { runState, ledger, rounds, finalOutputs, currentReq, previousReq } = input;

  const decisions = ledger.filter(
    (item) =>
      (item.type === 'decision' && item.status === 'active') ||
      (item.type === 'proposal' && item.status === 'accepted')
  );
  const deadlockedSet = new Set(runState.deadlocked_objection_ids ?? []);
  const unresolvedObjections = ledger.filter(
    (item) =>
      item.type === 'objection' &&
      (item.status === 'open' || item.unresolved || item.escalated || deadlockedSet.has(item.id))
  );
  const openIssues = ledger.filter(
    (item) => item.type === 'open_issue' && (item.status === 'open' || item.unresolved)
  );
  const flaggedClaims = collectFlaggedClaims(finalOutputs);
  const diffLines = computeRequirementsDiffLines(previousReq ?? null, currentReq);

  const latestSummaryRound = [...rounds]
    .filter((r) => r.summary && r.summary.trim())
    .sort((a, b) => b.number - a.number)[0];

  const sections: string[] = [];

  // 1. Accepted approach & core decisions
  const decisionLines: string[] = [];
  for (const item of decisions.slice(0, 5)) {
    decisionLines.push(`- ${item.id}: ${oneLine(item.text, 105)}`);
  }
  if (decisionLines.length === 0 && latestSummaryRound?.summary) {
    decisionLines.push(`- ${oneLine(latestSummaryRound.summary, 180)}`);
  }
  if (decisionLines.length === 0) {
    decisionLines.push(
      runState.end_reason
        ? `- Run ended (${runState.end_reason.replace(/_/g, ' ')}) after ${runState.current_round} round(s) with no formal decisions recorded.`
        : '- No accepted decisions recorded yet.'
    );
  }
  sections.push(`Accepted approach & core decisions:\n${decisionLines.join('\n')}`);

  // 2. Unresolved gaps, deadlocks, deferred objections
  const gapLines: string[] = [];
  for (const obj of unresolvedObjections.slice(0, 5)) {
    const tags: string[] = [];
    if (deadlockedSet.has(obj.id)) tags.push('deadlocked');
    if (obj.escalated) tags.push('escalated');
    if (obj.severity) tags.push(obj.severity);
    const suffix = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
    gapLines.push(`- ${obj.id}${suffix}: ${oneLine(obj.text, 100)}`);
  }
  for (const issue of openIssues.slice(0, 3)) {
    gapLines.push(`- ${issue.id} (issue): ${oneLine(issue.text, 95)}`);
  }
  if (gapLines.length === 0) {
    gapLines.push('- None remained open at the end of the previous run.');
  }
  sections.push(`Unresolved gaps, deadlocks & deferred objections:\n${gapLines.join('\n')}`);

  // 3. Unverified claims flagged by Claims Audit / Fact-Checker
  const claimLines: string[] = [];
  for (const claim of flaggedClaims.slice(0, 4)) {
    claimLines.push(
      `- [${claim.issue.replace(/_/g, ' ')}] "${oneLine(claim.quote, 80)}" — ${oneLine(claim.explanation, 75)}`
    );
  }
  if (claimLines.length === 0) {
    claimLines.push('- No unverified claims flagged by Claims Audit yet.');
  }
  sections.push(`Unverified claims & audit flags:\n${claimLines.join('\n')}`);

  // 4. Requirements changes since previous run
  const reqLines: string[] =
    diffLines.length > 0
      ? diffLines.map((l) => `- ${l}`)
      : currentReq
        ? [`- Evaluated against requirements v${currentReq.version} (no version change detected).`]
        : ['- Requirements version not recorded.'];
  sections.push(`Requirements changes since previous run:\n${reqLines.join('\n')}`);

  return trimBriefToWordLimit(sections.join('\n\n'), PROJECT_MEMORY_WORD_LIMIT);
}

export interface RefreshProjectMemoryOptions {
  testMode?: boolean;
  /** When false, skip live Orchestrator call and store the deterministic brief directly. Defaults to true when not in test mode. */
  useModel?: boolean;
  invokeModel?: (
    modelId: string,
    messages: ProviderMessage[],
    options: { temperature?: number; maxTokens?: number }
  ) => Promise<CallModelResult>;
}

/**
 * Generates or updates the project's single compact (~300-400 word) rolling internal brief
 * from the latest run state, ledger, claims audit, and requirements diff.
 * Falls back cleanly to a deterministic brief when in Test Mode or if the Orchestrator call fails.
 */
export async function refreshProjectMemoryFromRun(
  projectId: string,
  options: RefreshProjectMemoryOptions = {}
): Promise<ProjectMemoryRecord | null> {
  const rawRun = await getSetting(collabRunSettingKey(projectId));
  if (!rawRun) return null;

  let runState: CollabRunRecord;
  try {
    runState = JSON.parse(rawRun) as CollabRunRecord;
  } catch {
    return null;
  }
  if (runState.status === 'idle') return null;

  const [ledger, rounds, finalOutputs, previousMemory] = await Promise.all([
    db.ledger_items.where('project_id').equals(projectId).toArray(),
    db.rounds.where('project_id').equals(projectId).toArray(),
    db.final_outputs.where('project_id').equals(projectId).toArray(),
    getProjectMemory(projectId),
  ]);

  if (rounds.length === 0 && ledger.length === 0 && !runState.end_reason) {
    return previousMemory;
  }

  const currentReq = runState.approved_requirements_id
    ? ((await db.requirements.get(runState.approved_requirements_id)) ?? null)
    : null;
  const currentReqId = runState.approved_requirements_id ?? null;
  const sameRunAsStored =
    previousMemory?.source_run_ended_at != null &&
    runState.ended_at != null &&
    previousMemory.source_run_ended_at === runState.ended_at &&
    previousMemory.source_requirements_id === currentReqId;
  const prevReqIdForDiff = sameRunAsStored
    ? (previousMemory?.prev_source_requirements_id ?? null)
    : previousMemory?.source_requirements_id &&
        previousMemory.source_requirements_id !== currentReqId
      ? previousMemory.source_requirements_id
      : null;
  const previousReq = prevReqIdForDiff
    ? ((await db.requirements.get(prevReqIdForDiff)) ?? null)
    : null;

  const fallbackBrief = buildDeterministicProjectMemoryBrief({
    runState,
    ledger,
    rounds,
    finalOutputs,
    currentReq,
    previousReq,
    previousMemory,
  });

  const testMode = options.testMode ?? Boolean(runState.test_mode);
  const shouldUseModel = !testMode && options.useModel !== false;
  let finalBrief = fallbackBrief;
  let generatedBy: ProjectMemoryAuthor = 'fallback';

  if (shouldUseModel) {
    try {
      const [agents, models] = await Promise.all([
        db.agents.where('project_id').equals(projectId).toArray(),
        db.models.toArray(),
      ]);
      const orchestrator = agents.find((a) => a.kind === 'orchestrator');
      const orchReadiness = orchestrator
        ? isAgentModelReady(
            orchestrator,
            models,
            Date.now(),
            options.invokeModel
              ? undefined
              : {
                  hasModelKey: (m) => {
                    if (!m.has_key) return false;
                    if (!isVaultUnlocked()) return true;
                    return Boolean(getModelKey(m.id));
                  },
                }
          )
        : null;
      if (orchReadiness?.ready && orchReadiness.model) {
        const systemPrompt = [
          'You maintain a single compact rolling internal brief (300–400 words MAX) capturing cross-run project memory for an advisory team.',
          'Write plain, structured text with EXACTLY these four short sections:',
          '1. Accepted approach & core decisions:',
          '2. Unresolved gaps, deadlocks & deferred objections:',
          '3. Unverified claims & audit flags:',
          '4. Requirements changes since previous run:',
          'Preserve specific ledger IDs (e.g. O-001, P-002, D-003) accurately. Never invent IDs or facts. Do not wrap in markdown code fences. Stay under 390 words.',
        ].join('\n');

        const userParts = [
          previousMemory?.brief
            ? `Previous Project Memory:\n${previousMemory.brief}`
            : 'Previous Project Memory:\nNone (this is the first run brief).',
          `Latest Run Facts (deterministic extract):\n${fallbackBrief}`,
        ];
        const invoke = options.invokeModel ?? callModel;
        const result = await invoke(
          orchReadiness.model.id,
          [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userParts.join('\n\n') },
          ],
          { temperature: 0.2, maxTokens: 700 }
        );
        if (!result.error && result.text.trim().length >= 40) {
          finalBrief = trimBriefToWordLimit(
            sanitizeModelOutput(result.text),
            PROJECT_MEMORY_WORD_LIMIT
          );
          generatedBy = 'orchestrator';
        }
      }
    } catch {
      // Non-fatal: keep deterministic fallback brief
    }
  }

  return saveProjectMemory(projectId, finalBrief, generatedBy, {
    source_run_ended_at: runState.ended_at ?? Date.now(),
    source_end_reason: runState.end_reason ?? null,
    source_requirements_id: runState.approved_requirements_id ?? null,
    source_requirements_version:
      runState.approved_requirements_version ?? currentReq?.version ?? null,
    prev_source_requirements_id: prevReqIdForDiff,
    source_rounds: rounds.length || runState.current_round || 0,
  });
}
