export type ProviderType = 'openai_compatible' | 'anthropic' | 'gemini';
export type ModelStatus = 'active' | 'exhausted' | 'error';
export type AgentKind = 'orchestrator' | 'agent';

export type MessageChannel = 'orchestrator' | 'agent_discussion';
export type MessageAuthor = 'user' | 'orchestrator' | 'agent';
export type RequirementStatus = 'draft' | 'approved' | 'superseded';
export type FileScope = 'project' | 'attachment';
export type FileExtractionStatus = 'ready' | 'empty' | 'failed';
export type ChatRetentionPolicy = '7_days' | '30_days' | 'never';

export type LedgerItemType = 'decision' | 'open_issue' | 'proposal' | 'objection';
export type LedgerSeverity = 'low' | 'medium' | 'high' | 'critical';
export type ProposalStatus = 'open' | 'accepted' | 'rejected' | 'revised' | 'withdrawn';
export type ObjectionStatus = 'open' | 'resolved' | 'withdrawn' | 'accepted_risk';
export type OpenIssueStatus = 'open' | 'resolved';
export type DecisionStatus = 'active' | 'superseded';
export type LedgerItemStatus =
  | ProposalStatus
  | ObjectionStatus
  | OpenIssueStatus
  | DecisionStatus;

export type RoundStatus = 'in_progress' | 'complete';
export type RoundDisplayStatus = 'pending' | 'running' | 'complete' | 'failed';
export type RoundStep =
  | 'agent_turns'
  | 'cross_review'
  | 'focused_turns'
  | 'orchestrator_update'
  | 'stall_ruling'
  | 'complete';
export type RoundKind = 'normal' | 'focused';
export type FocusedPassLens = 'coverage' | 'premises' | 'claims' | 'consistency';
export type MinRoundsMode = 'soft' | 'strict';
export type RunStatus = 'idle' | 'running' | 'paused' | 'ended';
export type CollabDepth = 'quick' | 'standard' | 'deep';
export type RunEndReason =
  | 'early_exit'
  | 'deadlock'
  | 'cap_reached'
  | 'budget_reached'
  | 'stopped_by_user';
export type CollabTestScenario =
  | 'early_exit'
  | 'open_items'
  | 'deadlock'
  | 'cap'
  | 'failover'
  | 'all_exhausted'
  | 'orchestrator_failover';

export type ModelSwapReason =
  | 'quota_exhausted'
  | 'rate_limit'
  | 'auth_error'
  | 'network_error'
  | 'manual';

export type ModelSwapStep =
  | 'agent_turn'
  | 'orchestrator_update'
  | 'orchestrator_chat'
  | 'final_output'
  | 'tag_suggestions'
  | 'manual';

export interface ModelSwapBriefInfo {
  estimated_tokens: number;
  context_window: number;
  trimmed_sections: string[];
}

export interface ModelSwapRecord {
  id: string;
  project_id: string;
  agent_id: string;
  agent_name: string;
  from_model_id: string | null;
  from_model_name: string;
  to_model_id: string | null;
  to_model_name: string;
  reason: ModelSwapReason;
  detail: string;
  round: number | null;
  step: ModelSwapStep;
  brief?: ModelSwapBriefInfo;
  at: number;
}

export interface ProjectRecord {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
}

export interface ModelRecord {
  id: string;
  display_name: string;
  provider_type: ProviderType;
  base_url: string;
  model_id: string;
  key_last4: string; // empty string if keyless (e.g. Ollama)
  has_key: boolean;
  context_window: number;
  max_output_tokens?: number | null;
  is_free?: boolean;
  disabled?: boolean;
  non_chat?: boolean;
  non_chat_reason?: string | null;
  status: ModelStatus;
  cooldown_until: number | null;
  last_error: string | null;
  total_tokens_in: number;
  total_tokens_out: number;
  created_at: number;
  updated_at: number;
}

export type AgentFallbackMode = 'manual' | 'all_models';
export type ResearchAction = 'search_web' | 'fetch_page';
export type ResearchProviderId =
  | 'auto'
  | 'tavily'
  | 'brave'
  | 'serper'
  | 'google_cse'
  | 'wikipedia'
  | 'duckduckgo';
export type ResearchRoleMode = 'tagged' | 'all';
export type AgentResearchPermission = 'role_default' | 'allow' | 'deny';

export interface ResearchRequestItem {
  action: ResearchAction;
  query?: string;
  url?: string;
  reason?: string;
}

export interface ResearchSourceRecord {
  id: string;
  action: ResearchAction;
  query?: string;
  url: string;
  title: string;
  snippet: string;
  domain: string;
  provider: string;
  requested_by_agent_id?: string | null;
  requested_by_name?: string | null;
  round?: number | null;
  source_origin?: 'run' | 'claims_audit';
  retrieved_at: number;
}

export interface AgentRecord {
  id: string;
  project_id: string;
  kind: AgentKind;
  name: string;
  primary_tag: string | null;
  secondary_tags: string[];
  model_id: string | null;
  fallback_model_ids?: string[];
  fallback_mode?: AgentFallbackMode;
  research_permission?: AgentResearchPermission;
  position: number;
  created_at: number;
  updated_at: number;
}

export interface TagRecord {
  id: string;
  name: string;
  category: string;
  mission: string;
  focus_areas: string[];
  challenges: string[];
  out_of_scope: string[];
  output_format: string;
  is_seeded: boolean;
  updated_at: number;
}

export interface SettingRecord {
  key: string;
  value: string;
  updated_at: number;
}

export interface VaultEntryRecord {
  id: string; // 'access_token' or `model:${modelId}`
  value: string;
  updated_at: number;
}

export interface ModelTokenBreakdownEntry {
  model: string;
  tokens_in: number;
  tokens_out: number;
  tokens_thinking?: number;
  role: 'initial' | 'repair';
}

export interface RepairRetryInfo {
  original_model: string;
  repair_model: string;
  reason: 'invalid_json' | 'truncated';
}

export type DraftPermission = 'off' | 'ask' | 'allowed';
export type DraftProposalStatus =
  | 'pending'
  | 'creating'
  | 'created'
  | 'dismissed'
  | 'failed'
  | 'blocked_locked';

export interface MessageRecord {
  id: string;
  project_id: string;
  channel: MessageChannel;
  author: MessageAuthor;
  author_agent_id?: string | null;
  author_name?: string | null;
  author_primary_tag?: string | null;
  turn_phase?: 'initial' | 'cross_review' | 'focused' | 'stall_ruling' | null;
  event_kind?: 'kickoff' | 'round_summary' | 'exit' | 'warning' | 'model_swap' | null;
  content: string;
  raw_response?: string | null;
  round: number | null;
  model_used: string | null;
  tokens_in: number;
  tokens_out: number;
  tokens_thinking?: number;
  latency_ms?: number | null;
  invalid_turn?: boolean;
  repair_info?: RepairRetryInfo | null;
  token_breakdown?: ModelTokenBreakdownEntry[];
  draft_proposal?: DraftProposalStatus | null;
  draft_proposal_version?: number | null;
  draft_proposal_draft_id?: string | null;
  draft_proposal_error?: string | null;
  created_at: number;
  seq?: number;
  attachment_ids: string[];
  error?: string | null;
}

export interface NonFunctionalRequirementGroup {
  category: string;
  items: string[];
}

export interface FinalOutputRequirement {
  deliverable: string;
  structure: string;
  format: string;
  confirmed?: boolean;
}

export interface RequirementsContent {
  project_overview: {
    project_name: string;
    objective: string;
    problem: string;
    intended_outcome: string;
  };
  final_output?: FinalOutputRequirement | null;
  functional_requirements: string[];
  non_functional_requirements: NonFunctionalRequirementGroup[];
  constraints: string[];
  assumptions: string[];
  open_questions: string[];
  important_decisions: string[];
}

export type RequirementAuthor = 'orchestrator' | 'user';

export interface RequirementRecord {
  id: string;
  project_id: string;
  version: number;
  status: RequirementStatus;
  content: RequirementsContent;
  created_by?: RequirementAuthor;
  created_at: number;
  updated_at: number;
  approved_at: number | null;
}

export interface ProjectFileRecord {
  id: string;
  project_id: string;
  filename: string;
  mime_type: string;
  size: number;
  scope: FileScope;
  extraction_status: FileExtractionStatus;
  extraction_error: string | null;
  extracted_text: string;
  truncated: boolean;
  file_data: ArrayBuffer | null;
  created_at: number;
  updated_at: number;
}

export interface ProjectSummaryRecord {
  project_id: string;
  summary: string;
  summarized_until_created_at: number;
  message_count_covered: number;
  model_used: string | null;
  updated_at: number;
}

export interface SerializedProjectFileRecord
  extends Omit<ProjectFileRecord, 'file_data'> {
  file_data_b64: string | null;
  binary_excluded_reason: string | null;
}

export interface LedgerHistoryEntry {
  round: number;
  action: 'created' | 'updated' | 'merged_raise' | 'marked_unresolved';
  status: LedgerItemStatus;
  note: string;
  at: number;
}

export type UserLedgerDecisionValue =
  | 'approved'
  | 'rejected'
  | 'resolved'
  | 'accepted_risk';

export interface UserLedgerDecision {
  decision: UserLedgerDecisionValue;
  note?: string;
  decided_at: number;
}

export interface LedgerItemRecord {
  id: string; // e.g. D-001, I-001, P-001, O-001
  project_id: string;
  type: LedgerItemType;
  text: string;
  author_agent: string; // agent id or 'orchestrator'
  author_name: string;
  round: number;
  severity: LedgerSeverity | null; // objections and open_issues only
  status: LedgerItemStatus;
  created_at: number;
  updated_round: number;
  // Extra fields for objections:
  target_id?: string | null;
  evidence?: string | null;
  fix?: string | null;
  raise_count?: number;
  raises_by_agent?: Record<string, number>;
  position_changed_by_agent?: Record<string, boolean>;
  last_raised_round?: number;
  position_changed_since_last_raise?: boolean;
  // Optional non-indexed fields for deterministic coverage tracking:
  implicit_agreed_by?: string[];
  paired_norm_texts?: string[];
  // Optional non-indexed flag when a proposal would change an approved requirement
  requires_user_approval?: boolean;
  // Set true on still-open items when a run ends
  unresolved?: boolean;
  // Last round in which the Orchestrator issued a stall ruling on this item
  ruled_round?: number;
  // Set true when an Orchestrator stall ruling escalates the item to the user
  escalated?: boolean;
  // Open requires_user_approval proposal IDs associated with closing this objection
  resolution_pending_decision?: string[];
  // Decision applied by the user after the review ends (no Dexie schema bump)
  user_decision?: UserLedgerDecision;
  history?: LedgerHistoryEntry[];
}

export type StallRulingDecision =
  | 'resolve'
  | 'accept_risk'
  | 'accept'
  | 'reject'
  | 'escalate';

export interface StallRulingEntry {
  item_id: string;
  decision: StallRulingDecision;
  note: string;
}

export interface StallRulingOutput {
  rulings: StallRulingEntry[];
  summary: string;
}

export interface RoundProgress {
  new_objections_by_severity: {
    low: number;
    medium: number;
    high: number;
    critical: number;
    null: number;
  };
  new_proposals: number;
  new_issues: number;
  reraises: number;
  duplicates_suppressed: number;
  closed: {
    objections_resolved: number;
    objections_withdrawn: number;
    objections_accepted_risk: number;
    proposals_accepted: number;
    proposals_rejected: number;
    proposals_withdrawn: number;
  };
  revised_count: number;
  open_after: {
    objections: number;
    proposals: number;
    issues: number;
  };
  progress_score: number;
}

export interface AgentAgreementOutput {
  ref: string;
  note: string;
}

export interface AgentObjectionOutput {
  target: string;
  text: string;
  severity: LedgerSeverity;
  evidence: string;
  fix: string;
  repeats: string | null;
}

export interface AgentProposalOutput {
  text: string;
  rationale: string;
  revises: string | null;
}

export interface AgentPositionChangeOutput {
  ref: string;
  change: 'withdrawn' | 'revised' | 'maintained';
  note: string;
}

export interface AgentSignOffOutput {
  verdict: 'approve' | 'object';
  note: string;
}

export type CoverageCheckStatus = 'covered' | 'partial' | 'not_covered';

export interface CoverageCheckEntry {
  part_id: string;
  part?: string;
  status: CoverageCheckStatus;
  ledger_ids: string[];
  evidence?: string;
  note?: string;
}

export interface AgentStructuredOutput {
  agreements: AgentAgreementOutput[];
  objections: AgentObjectionOutput[];
  proposals: AgentProposalOutput[];
  position_changes: AgentPositionChangeOutput[];
  sign_off?: AgentSignOffOutput | null;
  no_new_points?: boolean;
  no_findings?: boolean;
  no_findings_note?: string | null;
  coverage_check?: CoverageCheckEntry[];
  research_requests?: ResearchRequestItem[];
  warnings?: string[];
}

export interface RoundAgentOutputRecord {
  agent_id: string;
  agent_name: string;
  primary_tag: string | null;
  position: number;
  model_used: string;
  tokens_in: number;
  tokens_out: number;
  tokens_thinking?: number;
  latency_ms: number;
  status: 'valid' | 'invalid';
  validation_error: string | null;
  raw_response: string;
  output: AgentStructuredOutput | null;
  repair_info?: RepairRetryInfo | null;
  token_breakdown?: ModelTokenBreakdownEntry[];
  created_at: number;
}

export interface RoundRecord {
  id: string; // `${project_id}:r${number}`
  project_id: string;
  number: number;
  summary: string;
  outcome: RunEndReason | null;
  status: RoundStatus;
  step: RoundStep;
  end_reason: RunEndReason | null;
  max_rounds: number;
  skipped_agents: Array<{ agent_id: string; agent_name: string; reason: string }>;
  next_agent_position: number;
  agent_outputs: RoundAgentOutputRecord[];
  cross_review_outputs?: RoundAgentOutputRecord[];
  cross_review_skipped_reason?: string | null;
  new_objection_severities?: LedgerSeverity[];
  exit_blocked_reason?: string | null;
  coverage_note?: string | null;
  consistency_note?: string | null;
  progress?: RoundProgress;
  stall_ruling_applied?: boolean;
  kind?: RoundKind;
  lens?: FocusedPassLens;
  beyond_round_cap?: boolean;
  focus_agent_ids?: string[];
  focus_directive?: string | null;
  research_sources?: ResearchSourceRecord[];
  research_searches_count?: number;
  raw_response?: string;
  started_at: number;
  completed_at: number | null;
}

export interface CollabPausedError {
  agent_id: string;
  agent_name: string;
  kind: 'orchestrator' | 'agent';
  model_id: string | null;
  model_name: string;
  error_type: string;
  message: string;
  skipped_candidates?: Array<{ model_id: string; model_name: string; reason: string }>;
  earliest_cooldown_until?: number | null;
  is_thrash_guard?: boolean;
  tried_models?: string[];
  at: number;
}

export interface CollabSwapNotice {
  agent_id: string;
  agent_name: string;
  from_model_name: string;
  to_model_name: string;
  reason: ModelSwapReason;
  detail?: string | null;
  round: number | null;
  at: number;
}

export type CollabTickerState = 'done' | 'in_progress' | 'waiting' | 'problem';

export interface CollabTickerItem {
  id: string;
  label: string;
  state: CollabTickerState;
  at: number;
  key?: string;
}

export type CollabRunDisplayStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'stopped'
  | 'finished'
  | 'failed'
  | 'interrupted';

export interface CollabRunRecord {
  project_id: string;
  status: RunStatus;
  depth?: CollabDepth;
  min_rounds?: number;
  max_rounds: number;
  initial_max_rounds?: number;
  round_extensions?: number[];
  engine_rules_version?: number;
  token_budget?: number;
  token_budget_warned?: boolean;
  current_round: number;
  current_agent_id: string | null;
  current_agent_name: string | null;
  end_reason: RunEndReason | null;
  end_explanation: string | null;
  deadlocked_objection_ids: string[];
  skipped_agents: Array<{ agent_id: string; agent_name: string; reason: string }>;
  tokens_in: number;
  tokens_out: number;
  tokens_thinking?: number;
  stall_rulings_used?: number;
  focused_passes_enabled?: boolean;
  min_rounds_mode?: MinRoundsMode;
  coverage_gate_enabled?: boolean;
  required_lenses?: FocusedPassLens[];
  extra_lens_rounds_used?: number;
  test_mode: boolean;
  test_scenario: CollabTestScenario | null;
  approved_requirements_id: string | null;
  approved_requirements_version: number | null;
  use_prior_memory?: boolean;
  prior_memory_snapshot?: string | null;
  research_enabled?: boolean;
  research_max_per_run?: number;
  research_max_per_round?: number;
  research_searches_used?: number;
  research_role_mode?: ResearchRoleMode;
  research_sources?: ResearchSourceRecord[];
  research_disabled_reason?: string | null;
  paused_error: CollabPausedError | null;
  pause_requested: boolean;
  interrupted?: boolean;
  ticker_events?: CollabTickerItem[];
  swap_count?: number;
  thrash_confirmed_at_count?: number;
  pending_thrash_swap?: {
    agent_id: string;
    agent_name: string;
    from_model_id: string | null;
    from_model_name: string;
    to_model_id: string;
    to_model_name: string;
    reason: ModelSwapReason;
    detail: string;
    round: number | null;
    step: ModelSwapStep;
    brief?: ModelSwapBriefInfo;
  } | null;
  tried_failed_models?: Record<
    string,
    { reason: string; cooldown_until: number | null; at: number }
  >;
  last_swap_notice?: CollabSwapNotice | null;
  started_at: number | null;
  ended_at: number | null;
  updated_at: number;
}

export type ProjectMemoryAuthor = 'orchestrator' | 'fallback' | 'user';

export interface ProjectMemoryRecord {
  project_id: string;
  brief: string;
  source_run_ended_at: number | null;
  source_end_reason: RunEndReason | null;
  source_requirements_id: string | null;
  source_requirements_version: number | null;
  prev_source_requirements_id?: string | null;
  source_rounds: number;
  generated_by: ProjectMemoryAuthor;
  created_at: number;
  updated_at: number;
}

export type FinalOutputStatus = 'generating' | 'complete' | 'partial' | 'failed';
export type FinalOutputPartStatus = 'pending' | 'complete' | 'partial' | 'failed';
export type FinalOutputPartKey = 'architecture' | 'unresolved_tradeoffs' | 'development_prompt';
export type FinalOutputMode = 'software_build' | 'document';

export interface FinalOutputSource {
  mode?: FinalOutputMode;
  end_reason: RunEndReason | null;
  rounds: number;
  ledger_counts: {
    by_type: Record<LedgerItemType, number>;
    by_status: Record<string, number>;
    total: number;
  };
  models_used: Partial<Record<FinalOutputPartKey, string>>;
  unresolved_ids: string[];
  deterministic_fallback_ids?: string[];
  deterministic_fallback_ids_by_part?: Partial<Record<FinalOutputPartKey, string[]>>;
  part_errors?: Partial<Record<FinalOutputPartKey, string>>;
  warnings?: Partial<Record<FinalOutputPartKey, string[]>>;
  unconfirmed_requirements?: boolean;
  requirements_version?: number | null;
  sanitized_ids?: Partial<Record<FinalOutputPartKey, string[]>>;
  remaining_ids?: Partial<Record<FinalOutputPartKey, string[]>>;
  token_usage?: Partial<Record<FinalOutputPartKey, PartTokenUsage>>;
  expanded_sections?: Partial<Record<FinalOutputPartKey, ExpandedSectionRecord[]>>;
  softened_from_version?: number;
  softened_claims_count?: number;
  research_sources?: FinalOutputResearchSourceItem[];
}

export interface FinalOutputResearchSourceItem {
  id: string;
  title: string;
  url: string;
  domain: string;
  provider: string;
  retrieved_at: number;
}

export interface ExpandedSectionRecord {
  label: string;
  before_words: number;
  after_words: number;
}

export interface PartTokenUsage {
  tokens_in: number;
  tokens_out: number;
  tokens_thinking?: number;
}

export type ClaimsAuditStatus = 'complete' | 'fallback' | 'failed';
export type ClaimsAuditSource = 'model' | 'scan_only';
export type ClaimAuditKind =
  | 'figure'
  | 'year'
  | 'percentage'
  | 'margin'
  | 'attribution'
  | 'acronym_expansion'
  | 'repeated_qualifier'
  | 'strategic_claim'
  | 'other';
export type ClaimAuditIssue =
  | 'likely_wrong'
  | 'unverifiable'
  | 'invented_precision'
  | 'inconsistent'
  | 'overstated';
export type ClaimAuditConfidence = 'low' | 'medium' | 'high';

export interface ClaimAuditItem {
  id: string;
  quote: string;
  kind: ClaimAuditKind;
  issue: ClaimAuditIssue;
  explanation: string;
  suggested_fix: string;
  confidence: ClaimAuditConfidence;
  from_scan?: boolean;
  source_url?: string;
  verification?: 'verified' | 'unsourced' | 'contradicted';
}

export interface VerifiedClaimAuditItem {
  id: string;
  quote: string;
  explanation: string;
  source_title: string;
  source_url: string;
}

export interface ClaimsAuditResult {
  status: ClaimsAuditStatus;
  source: ClaimsAuditSource;
  generated_at: number;
  items: ClaimAuditItem[];
  verified_claims?: VerifiedClaimAuditItem[];
  research_used?: boolean;
  searches_used?: number;
  provider?: string;
  queries?: string[];
  checked_claims_count?: number;
  flagged_claims_count?: number;
  retrieved_sources?: ResearchSourceRecord[];
  summary: string;
  dropped_quotes?: number;
  truncated_note?: string;
  error?: string;
  tokens_in?: number;
  tokens_out?: number;
  tokens_thinking?: number;
  stale?: boolean;
  stale_reason?: string;
}

export type LengthTargetKind = 'approx' | 'range' | 'max' | 'min';
export type LengthCheckStatus = 'ok' | 'short' | 'long' | 'unparsed';

export interface LengthTarget {
  kind: LengthTargetKind;
  target?: number;
  min?: number;
  max?: number;
  source: string;
  source_label?: string;
  wpm?: number;
  minutes?: number;
}

export interface LengthCheckResult {
  status: LengthCheckStatus;
  actual: number;
  target?: number;
  min?: number;
  max?: number;
  source?: string;
  source_label?: string;
  wpm?: number;
  minutes?: number;
}

export interface SectionBudget {
  label: string;
  words: number;
  derived?: 'time_range' | 'equal_split';
}

export interface SectionLengthResult {
  label: string;
  budget: number;
  actual: number;
  status: 'ok' | 'short';
  derived?: 'time_range' | 'equal_split';
}

export interface SpokenLengthEstimate {
  words: number;
  wpm: number;
  minutes: number;
}

export type RequirementTraceStatus = 'found' | 'not_found' | 'length' | 'trivial' | 'style';

export interface RequirementTraceItem {
  part_id: string;
  label: string;
  status: RequirementTraceStatus;
  matched_tokens: string[];
}

export type HedgingCheckStatus = 'ok' | 'high';

export interface HedgingCheckResult {
  count: number;
  per_1000_words: number;
  status: HedgingCheckStatus;
}

export interface FinalOutputAutoChecks {
  generated_at: number;
  length: LengthCheckResult;
  ids: {
    removed: number;
    remaining: number;
  };
  parts: RequirementTraceItem[];
  hedging?: HedgingCheckResult;
  waived_lenses?: FocusedPassLens[];
  sections?: SectionLengthResult[];
  spoken?: SpokenLengthEstimate;
  expanded_sections?: ExpandedSectionRecord[];
  source_attributions?: number;
  source_attributions_total?: number;
  source_attributions_exempt?: number;
  source_attributions_sources_present?: boolean;
  source_attribution_examples?: string[];
  search_backend?: {
    provider: string;
    limited: boolean;
  };
  data_requirement_warnings?: Array<{
    part_id: string;
    label: string;
    figure_count: number;
    no_pages_fetched?: boolean;
  }>;
}

export interface FinalOutputRecord {
  id: string;
  project_id: string;
  version: number;
  mode?: FinalOutputMode;
  architecture: string;
  unresolved_tradeoffs: string;
  development_prompt: string;
  created_at: number;
  edited_at: number | null;
  source: FinalOutputSource;
  status: FinalOutputStatus;
  part_status: Record<FinalOutputPartKey, FinalOutputPartStatus>;
  claims_audit?: ClaimsAuditResult;
  auto_checks?: FinalOutputAutoChecks;
}

export interface TeamPresetAgentSlot {
  name: string;
  primary_tag: string | null;
  secondary_tags: string[]; // max 2
}

export interface TeamPresetRecord {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  agents: TeamPresetAgentSlot[];
  created_at: number;
  updated_at: number;
}

export interface TeamSuggestionAgent {
  id: string;
  name: string;
  primary_tag: string;
  secondary_tags: string[];
  why: string;
  approved: boolean;
  rejected: boolean;
}

export interface TeamSuggestionDraft {
  project_id: string;
  requirements_version: number;
  agents: TeamSuggestionAgent[];
  notes: string;
  model_used: string;
  created_at: number;
}

export interface BackupPayload {
  schema: 'agent-council-backup';
  version: 1 | 2 | 3 | 4 | 5;
  exported_at: string;
  includes_vault: boolean;
  data: {
    projects: ProjectRecord[];
    agents: AgentRecord[];
    tags: TagRecord[];
    settings: SettingRecord[];
    models?: ModelRecord[];
    vault_entries?: VaultEntryRecord[];
    messages?: MessageRecord[];
    requirements?: RequirementRecord[];
    project_files?: SerializedProjectFileRecord[];
    project_summaries?: ProjectSummaryRecord[];
    ledger_items?: LedgerItemRecord[];
    rounds?: RoundRecord[];
    model_swaps?: ModelSwapRecord[];
    final_outputs?: FinalOutputRecord[];
    team_presets?: TeamPresetRecord[];
  };
}
