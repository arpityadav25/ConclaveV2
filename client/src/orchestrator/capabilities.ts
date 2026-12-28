import type { AgentRecord, CollabDepth, ProjectMemoryRecord, ResearchProviderId } from '@/db/types';
import {
  DEFAULT_DEPTH,
  DEPTH_PRESET_ORDER,
  DEPTH_PRESETS,
  isClaimsAuditEnabled,
  isCollabDepth,
  isCrossReviewEnabled,
  isStallRulingEnabled,
} from '@/engine/depth';
import { FOCUSED_PASS_LENS_ORDER } from '@/engine/focusedPass';
import { PROJECT_MEMORY_WORD_LIMIT, countBriefWords } from '@/engine/projectMemory';
import { REQUIREMENT_CHANGE_PREFIX } from '@/engine/prompts';
import { isAgentResearchAllowed } from '@/engine/research';
import { ENGINE_RUN_STATUS, type RunStatusContextSnapshot } from '@/engine/runStatus';

export const WORKSPACE_CAPABILITIES_HEADER = 'Workspace Capabilities (Fixed Contract)';
export const WORKSPACE_STATE_LABEL = 'WORKSPACE STATE';
/** Hard upper bound (at ~4 chars/token) so capabilities stay a map, not a changelog. */
export const MAX_WORKSPACE_CAPABILITIES_TOKENS = 260;

export type WorkspaceCapabilityLayer = 'chat' | 'review' | 'workspace' | 'limit';

export interface WorkspaceCapabilityEntry {
  id: string;
  layer: WorkspaceCapabilityLayer;
  text: string;
}

export type WorkspaceClaimsAuditState =
  | { kind: 'unknown' }
  | { kind: 'none' }
  | { kind: 'present'; webVerified: boolean; fallback: boolean; stale: boolean };

export interface RuntimeCapabilitiesSnapshot {
  /** True when persisted run state could not be read; avoids false "not started" claims. */
  runStatusUnreadable?: boolean;
  /** True when a run has started/paused/ended (even if legacy depth/research fields are unset). */
  runStarted?: boolean;
  /** Depth recorded on the project's latest/active run, or null if not started / legacy unset. */
  runDepth: CollabDepth | null;
  focusedPassesEnabled: boolean | null;
  researchEnabledForRun: boolean | null;
  researchProvider: ResearchProviderId;
  eligibleResearchAgents: number;
  totalSpecialists: number;
  projectMemoryExists: boolean;
  projectMemoryWords: number;
  claimsAuditPresent: boolean;
  claimsAuditWebVerified: boolean;
  claimsAuditFallback?: boolean;
  claimsAuditStale?: boolean;
  collabTestMode: boolean;
}

function summarizeDepthGating(): string {
  const skipped: string[] = [];
  const enabled: string[] = [];

  for (const depth of DEPTH_PRESET_ORDER) {
    const preset = DEPTH_PRESETS[depth];
    const hasAllGates =
      isCrossReviewEnabled(depth) &&
      isStallRulingEnabled(depth) &&
      preset.focusedPassesEnabled &&
      isClaimsAuditEnabled(depth);
    if (hasAllGates) {
      enabled.push(preset.label);
    } else {
      skipped.push(preset.label);
    }
  }

  const lenses = FOCUSED_PASS_LENS_ORDER.join(', ');
  const skippedPart = skipped.length > 0 ? `${skipped.join('/')} skip` : 'No depth skips';
  const enabledPart = enabled.length > 0 ? `${enabled.join('/')} enable` : 'None enable';
  return `Depths: ${skippedPart}; ${enabledPart} cross_review+sign_off, stall_ruling, focused_pass (${lenses}), auto claims_audit (low/med/high confidence, optional web check, softening).`;
}

/**
 * Returns the canonical static workspace capability manifest derived from live
 * engine exports so renames or depth-gating changes stay in sync.
 */
export function getWorkspaceCapabilityEntries(): readonly WorkspaceCapabilityEntry[] {
  return [
    {
      id: 'guardrail',
      layer: 'chat',
      text: 'Check this list before proposing new features; point to existing controls/depths instead of suggesting rebuilds. Listed support != active—check RUN STATUS and WORKSPACE STATE.',
    },
    {
      id: 'chat_boundaries',
      layer: 'chat',
      text: 'Chat can/cannot: interview, inspect requirements/files/run status, propose drafts. Cannot web-search, auto-approve, edit running prompts, or read projectMemory text.',
    },
    {
      id: 'team_review_core',
      layer: 'review',
      text: `Team Review: ledger, objection evidence+fix, "${REQUIREMENT_CHANGE_PREFIX}" user gate, failover/cooldowns, deliverable checks, optional run web search (env/Vault key or Wikipedia).`,
    },
    {
      id: 'depth_gating',
      layer: 'review',
      text: summarizeDepthGating(),
    },
    {
      id: 'workspace_features',
      layer: 'workspace',
      text: `Workspace: per-project projectMemory (<=${PROJECT_MEMORY_WORD_LIMIT}w, reviews/audits only), built-in/custom presets & tags, JSON backup.`,
    },
    {
      id: 'known_gaps',
      layer: 'limit',
      text: 'Gaps: no chat web search, no continuing one review across requirement versions, no cross-project memory.',
    },
  ];
}

let cachedCapabilitiesText: string | null = null;

/**
 * Formats the strictly static Workspace Capabilities block for the system prompt.
 * Never include per-project or runtime-specific values here.
 */
export function buildWorkspaceCapabilitiesText(): string {
  if (cachedCapabilitiesText !== null) {
    return cachedCapabilitiesText;
  }
  const lines = getWorkspaceCapabilityEntries().map((entry) => `- ${entry.text}`);
  cachedCapabilitiesText = [WORKSPACE_CAPABILITIES_HEADER, ...lines].join('\n');
  return cachedCapabilitiesText;
}

/**
 * Builds a local-only RuntimeCapabilitiesSnapshot directly from the already-loaded
 * `runStatus` snapshot plus lightweight local settings (zero extra DB reads for
 * run state or final outputs, zero HTTP calls).
 */
export function buildWorkspaceStateSnapshot(input: {
  runStatus: RunStatusContextSnapshot;
  agents: AgentRecord[];
  memoryRec: ProjectMemoryRecord | null;
  researchProvider: ResearchProviderId;
  testMode: boolean;
}): RuntimeCapabilitiesSnapshot {
  const specialists = input.agents.filter((a) => a.kind === 'agent');
  const brief = input.memoryRec?.brief.trim() ?? '';

  if (input.runStatus.kind === 'unreadable') {
    const eligibleResearchAgents = specialists.filter((agent) =>
      isAgentResearchAllowed(agent, 'tagged', specialists)
    ).length;
    return {
      runStatusUnreadable: true,
      runStarted: false,
      runDepth: null,
      focusedPassesEnabled: null,
      researchEnabledForRun: null,
      researchProvider: input.researchProvider,
      eligibleResearchAgents,
      totalSpecialists: specialists.length,
      projectMemoryExists: brief.length > 0,
      projectMemoryWords: countBriefWords(brief),
      claimsAuditPresent: false,
      claimsAuditWebVerified: false,
      claimsAuditFallback: false,
      claimsAuditStale: false,
      collabTestMode: input.testMode,
    };
  }

  const { runState, latestFinalOutput } = input.runStatus;
  const runStarted = runState.status !== ENGINE_RUN_STATUS.IDLE;
  const runDepth = isCollabDepth(runState.depth) ? runState.depth : null;
  const focusedPassesEnabled =
    typeof runState.focused_passes_enabled === 'boolean'
      ? runState.focused_passes_enabled
      : null;
  const researchEnabledForRun = runStarted
    ? Boolean(runState.research_enabled)
    : null;
  const roleMode = runState.research_role_mode === 'all' ? 'all' : 'tagged';
  const eligibleResearchAgents = specialists.filter((agent) =>
    isAgentResearchAllowed(agent, roleMode, specialists)
  ).length;

  const claimsAudit = latestFinalOutput?.claims_audit;
  const claimsAuditPresent = Boolean(claimsAudit && claimsAudit.status !== 'failed');

  return {
    runStatusUnreadable: false,
    runStarted,
    runDepth,
    focusedPassesEnabled,
    researchEnabledForRun,
    researchProvider: input.researchProvider,
    eligibleResearchAgents,
    totalSpecialists: specialists.length,
    projectMemoryExists: brief.length > 0,
    projectMemoryWords: countBriefWords(brief),
    claimsAuditPresent,
    claimsAuditWebVerified: claimsAuditPresent && Boolean(claimsAudit?.research_used),
    claimsAuditFallback: claimsAuditPresent && claimsAudit?.status === 'fallback',
    claimsAuditStale: claimsAuditPresent && Boolean(claimsAudit?.stale),
    collabTestMode: input.testMode,
  };
}

function formatBoolGate(value: boolean): string {
  return value ? 'on' : 'off';
}

function formatWordCount(count: number): string {
  return `${count} ${count === 1 ? 'word' : 'words'}`;
}

/**
 * Formats the compact, local-only per-project runtime capability snapshot
 * placed inside the untrusted user-context block (never in the system prompt).
 */
export function formatWorkspaceStateBlock(snapshot: RuntimeCapabilitiesSnapshot): string {
  let gatesLine: string;
  let researchRunState: string;
  let auditLine: string;

  if (snapshot.runStatusUnreadable) {
    gatesLine = 'Run depth: unknown (run status unreadable)';
    researchRunState = 'unknown (run status unreadable)';
    auditLine = 'Claims audit on latest deliverable: unknown (run status unreadable)';
  } else {
    const isLegacyRun = Boolean(snapshot.runStarted && snapshot.runDepth === null);
    if (isLegacyRun) {
      const focusedOn = snapshot.focusedPassesEnabled === true;
      gatesLine = `Run depth: legacy (unspecified) | cross_review+sign_off: off, stall_ruling: off, focused_pass: ${formatBoolGate(focusedOn)}, auto claims_audit: off`;
    } else {
      const effectiveDepth = snapshot.runDepth ?? DEFAULT_DEPTH;
      const preset = DEPTH_PRESETS[effectiveDepth];
      const focusedOn =
        typeof snapshot.focusedPassesEnabled === 'boolean'
          ? snapshot.focusedPassesEnabled
          : preset.focusedPassesEnabled;
      const depthLabel = snapshot.runDepth
        ? DEPTH_PRESETS[snapshot.runDepth].label
        : `not started (default ${preset.label})`;
      gatesLine = `Run depth: ${depthLabel} | cross_review+sign_off: ${formatBoolGate(isCrossReviewEnabled(effectiveDepth))}, stall_ruling: ${formatBoolGate(isStallRulingEnabled(effectiveDepth))}, focused_pass: ${formatBoolGate(focusedOn)}, auto claims_audit: ${formatBoolGate(isClaimsAuditEnabled(effectiveDepth))}`;
    }

    researchRunState =
      snapshot.researchEnabledForRun === null
        ? 'not started (optional per run)'
        : snapshot.researchEnabledForRun
          ? 'on for run'
          : 'off for run';

    if (snapshot.claimsAuditPresent) {
      const tags: string[] = [];
      if (snapshot.claimsAuditFallback) {
        tags.push('fallback scan');
      } else {
        tags.push(snapshot.claimsAuditWebVerified ? 'web-checked' : 'memory-only');
      }
      if (snapshot.claimsAuditStale) {
        tags.push('stale');
      }
      auditLine = `Claims audit on latest deliverable: present (${tags.join(', ')})`;
    } else {
      auditLine = 'Claims audit on latest deliverable: none';
    }
  }

  const researchLine = `Web research: ${researchRunState} | preferred provider: ${snapshot.researchProvider} | eligible specialists: ${snapshot.eligibleResearchAgents}/${snapshot.totalSpecialists}`;

  const memoryLine = snapshot.projectMemoryExists
    ? `Project memory (editable in UI; text not loaded in chat): present (${formatWordCount(snapshot.projectMemoryWords)})`
    : 'Project memory (editable in UI; text not loaded in chat): none';

  const testLine = `Practice/test mode: ${snapshot.collabTestMode ? 'on' : 'off'}`;

  return [gatesLine, researchLine, memoryLine, auditLine, testLine].join('\n');
}
