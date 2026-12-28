import type { CollabDepth, ResearchProviderId } from '@/db/types';
import {
  DEFAULT_DEPTH,
  DEPTH_PRESET_ORDER,
  DEPTH_PRESETS,
  isClaimsAuditEnabled,
  isCrossReviewEnabled,
  isStallRulingEnabled,
} from '@/engine/depth';
import { FOCUSED_PASS_LENS_ORDER } from '@/engine/focusedPass';
import { PROJECT_MEMORY_WORD_LIMIT } from '@/engine/projectMemory';
import { REQUIREMENT_CHANGE_PREFIX } from '@/engine/prompts';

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

export interface RuntimeCapabilitiesSnapshot {
  /** Depth recorded on the project's latest/active run, or null if no run exists yet. */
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

/**
 * Formats the strictly static Workspace Capabilities block for the system prompt.
 * Never include per-project or runtime-specific values here.
 */
export function buildWorkspaceCapabilitiesText(): string {
  const lines = getWorkspaceCapabilityEntries().map((entry) => `- ${entry.text}`);
  return [WORKSPACE_CAPABILITIES_HEADER, ...lines].join('\n');
}

function formatBoolGate(value: boolean): string {
  return value ? 'on' : 'off';
}

/**
 * Formats the compact, local-only per-project runtime capability snapshot
 * placed inside the untrusted user-context block (never in the system prompt).
 */
export function formatWorkspaceStateBlock(snapshot: RuntimeCapabilitiesSnapshot): string {
  const depth = snapshot.runDepth;
  const effectiveDepth = depth ?? DEFAULT_DEPTH;
  const preset = DEPTH_PRESETS[effectiveDepth];
  const focusedOn =
    typeof snapshot.focusedPassesEnabled === 'boolean'
      ? snapshot.focusedPassesEnabled
      : preset.focusedPassesEnabled;
  const depthLabel = depth ? DEPTH_PRESETS[depth].label : `not started (default ${preset.label})`;

  const gatesLine = `Run depth: ${depthLabel} | cross_review+sign_off: ${formatBoolGate(isCrossReviewEnabled(effectiveDepth))}, stall_ruling: ${formatBoolGate(isStallRulingEnabled(effectiveDepth))}, focused_pass: ${formatBoolGate(focusedOn)}, auto claims_audit: ${formatBoolGate(isClaimsAuditEnabled(effectiveDepth))}`;

  const researchRunState =
    snapshot.researchEnabledForRun === null
      ? 'not started (optional per run)'
      : snapshot.researchEnabledForRun
        ? 'on for run'
        : 'off for run';
  const researchLine = `Web research: ${researchRunState} | preferred provider: ${snapshot.researchProvider} | eligible specialists: ${snapshot.eligibleResearchAgents}/${snapshot.totalSpecialists}`;

  const memoryLine = snapshot.projectMemoryExists
    ? `Project memory (editable in UI; text not loaded in chat): present (${snapshot.projectMemoryWords} words)`
    : 'Project memory (editable in UI; text not loaded in chat): none';

  const auditLine = snapshot.claimsAuditPresent
    ? `Claims audit on latest deliverable: present (${snapshot.claimsAuditWebVerified ? 'web-checked' : 'memory-only'})`
    : 'Claims audit on latest deliverable: none';

  const testLine = `Practice/test mode: ${snapshot.collabTestMode ? 'on' : 'off'}`;

  return [gatesLine, researchLine, memoryLine, auditLine, testLine].join('\n');
}
