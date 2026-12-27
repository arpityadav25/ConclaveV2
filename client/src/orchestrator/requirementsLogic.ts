import type {
  FinalOutputMode,
  FinalOutputRequirement,
  NonFunctionalRequirementGroup,
  RequirementsContent,
} from '@/db/types';
import { parseLengthTarget } from '@/engine/deliverableChecks';
import { sanitizeModelOutput } from '@/engine/untrusted';

export function hasFinalOutputRequirement(
  content: RequirementsContent | null | undefined
): boolean {
  const fo = content?.final_output;
  if (!fo) return false;
  return Boolean(
    fo.deliverable.trim() || fo.structure.trim() || fo.format.trim()
  );
}

export function isFinalOutputConfirmed(
  content: RequirementsContent | null | undefined
): boolean {
  return hasFinalOutputRequirement(content) && Boolean(content?.final_output?.confirmed);
}

export function getUnconfirmedVersionBannerText(
  record: { status: string; content: RequirementsContent } | null | undefined,
  existingDraft?: { version: number } | null
): string | null {
  if (!record || record.status === 'draft') return null;
  const finalOutputUnconfirmed = !isFinalOutputConfirmed(record.content);
  const assumptionsCount = record.content.assumptions.length;
  if (!finalOutputUnconfirmed && assumptionsCount === 0) return null;

  const actionSentence = existingDraft
    ? `A draft (v${existingDraft.version}) is waiting. Open it to confirm them.`
    : finalOutputUnconfirmed && assumptionsCount === 0
      ? 'Start new draft to confirm it.'
      : 'Start new draft to confirm them.';

  if (finalOutputUnconfirmed && assumptionsCount > 0) {
    return `Final Output and ${assumptionsCount} assumption(s) are still unconfirmed. ${actionSentence}`;
  }
  if (finalOutputUnconfirmed) {
    return `Final Output is still unconfirmed. ${actionSentence}`;
  }
  return `${assumptionsCount} assumption(s) are still unconfirmed. ${actionSentence}`;
}

export function buildApproveDialogDescription(
  selected: { version: number; content: RequirementsContent } | null | undefined,
  approvedVersion: { version: number } | null | undefined
): string {
  const base = approvedVersion
    ? `Approving this draft makes v${selected?.version} the active brief for your team. Version v${approvedVersion.version} will stay saved in history.`
    : 'Approving this draft marks it as ready for your team to review together.';
  if (!selected) return base;

  const unconfirmedParts: string[] = [];
  if (!isFinalOutputConfirmed(selected.content)) {
    unconfirmedParts.push('Final Output');
  }
  const assumptionsCount = selected.content.assumptions.length;
  if (assumptionsCount > 0) {
    unconfirmedParts.push(`${assumptionsCount} assumption(s)`);
  }
  if (unconfirmedParts.length === 0) {
    return base;
  }
  return `${base}\nUnconfirmed in this draft: ${unconfirmedParts.join(' and ')}. If you approve now, the final plan will carry an unconfirmed-requirements notice.`;
}

function toOptionalFinalOutput(
  value: unknown,
  errors: string[],
  allowConfirmedFinalOutput = true
): FinalOutputRequirement | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    errors.push('"final_output" must be an object with deliverable, structure, and format strings.');
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  const readStr = (field: string): string => {
    const v = obj[field];
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') {
      errors.push(`"final_output.${field}" must be a string.`);
      return '';
    }
    return sanitizeModelOutput(v);
  };
  const deliverable = readStr('deliverable');
  const structure = readStr('structure');
  const format = readStr('format');
  if (obj.confirmed !== undefined && typeof obj.confirmed !== 'boolean') {
    errors.push('"final_output.confirmed" must be a boolean.');
  }
  const confirmed = allowConfirmedFinalOutput ? obj.confirmed === true : false;
  if (!deliverable && !structure && !format && !confirmed) {
    return undefined;
  }
  return { deliverable, structure, format, confirmed };
}

function toCleanStringArray(value: unknown, field: string, errors: string[]): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    errors.push(`"${field}" must be an array of strings.`);
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string') {
      errors.push(`"${field}[${i}]" must be a string.`);
    } else {
      const clean = sanitizeModelOutput(item);
      if (clean.length > 0) {
        out.push(clean);
      }
    }
  }
  return out;
}

function toNonFunctionalGroups(
  value: unknown,
  errors: string[]
): NonFunctionalRequirementGroup[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    errors.push('"non_functional_requirements" must be an array of { category, items } objects.');
    return [];
  }
  const out: NonFunctionalRequirementGroup[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`"non_functional_requirements[${i}]" must be an object.`);
      continue;
    }
    const group = item as Record<string, unknown>;
    const category =
      typeof group.category === 'string' ? sanitizeModelOutput(group.category) : '';
    if (!category) {
      errors.push(`"non_functional_requirements[${i}].category" must be a non-empty string.`);
      continue;
    }
    const items = toCleanStringArray(
      group.items,
      `non_functional_requirements[${i}].items`,
      errors
    );
    if (items.length > 0) {
      out.push({ category, items });
    }
  }
  return out;
}

export interface ValidateRequirementsOptions {
  allowConfirmedFinalOutput?: boolean;
}

export function validateRequirementsContent(
  raw: unknown,
  options: ValidateRequirementsOptions = {}
): { ok: true; content: RequirementsContent } | { ok: false; errors: string[] } {
  const allowConfirmedFinalOutput = options.allowConfirmedFinalOutput ?? true;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Requirements data must be a JSON object.'] };
  }

  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  const overviewRaw = obj.project_overview;
  if (!overviewRaw || typeof overviewRaw !== 'object' || Array.isArray(overviewRaw)) {
    errors.push('"project_overview" must be an object.');
  }
  const ov = (overviewRaw && typeof overviewRaw === 'object' ? overviewRaw : {}) as Record<
    string,
    unknown
  >;

  const reqStr = (field: string): string => {
    const v = ov[field];
    const clean = typeof v === 'string' ? sanitizeModelOutput(v) : '';
    if (!clean) {
      errors.push(`"project_overview.${field}" must be a non-empty string.`);
      return '';
    }
    return clean;
  };

  const project_overview = {
    project_name: reqStr('project_name'),
    objective: reqStr('objective'),
    problem: reqStr('problem'),
    intended_outcome: reqStr('intended_outcome'),
  };

  const functional_requirements = toCleanStringArray(
    obj.functional_requirements,
    'functional_requirements',
    errors
  );
  if (functional_requirements.length === 0) {
    errors.push('"functional_requirements" must contain at least one requirement.');
  }

  const non_functional_requirements = toNonFunctionalGroups(
    obj.non_functional_requirements,
    errors
  );
  const constraints = toCleanStringArray(obj.constraints, 'constraints', errors);
  const assumptions = toCleanStringArray(obj.assumptions, 'assumptions', errors);
  const open_questions = toCleanStringArray(obj.open_questions, 'open_questions', errors);
  const important_decisions = toCleanStringArray(
    obj.important_decisions,
    'important_decisions',
    errors
  );
  const final_output = toOptionalFinalOutput(obj.final_output, errors, allowConfirmedFinalOutput);

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    content: {
      project_overview,
      ...(final_output ? { final_output } : {}),
      functional_requirements,
      non_functional_requirements,
      constraints,
      assumptions,
      open_questions,
      important_decisions,
    },
  };
}

/**
 * Safely extracts a JSON object string from raw model output (handles optional
 * markdown ```json fences or brief preamble/postscript prose).
 */
export function extractJsonBlock(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // Prefer fenced JSON block
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]?.trim()) {
    return fenceMatch[1].trim();
  }

  // Fallback to outermost { ... }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) {
    return trimmed.slice(start, end + 1);
  }
  return null;
}

export function formatRequirementsForContext(content: RequirementsContent): string {
  const fo = content.final_output;
  const hasFo = hasFinalOutputRequirement(content);
  const lines: string[] = [
    `Project Name: ${content.project_overview.project_name}`,
    `Objective: ${content.project_overview.objective}`,
    `Problem: ${content.project_overview.problem}`,
    `Intended Outcome: ${content.project_overview.intended_outcome}`,
    '',
    'Final Output:',
    ...(hasFo && fo
      ? [
          `- Deliverable: ${fo.deliverable || 'Not set'}`,
          `- Structure & style: ${fo.structure || 'Not set'}`,
          `- Preferred format: ${fo.format || 'Not set'}`,
          `- Confirmation status: ${fo.confirmed ? 'Confirmed by owner' : 'Proposed / awaiting owner confirmation'}`,
        ]
      : ['- Not set']),
    '',
    'Functional Requirements:',
    ...content.functional_requirements.map((item) => `- ${item}`),
  ];

  if (content.non_functional_requirements.length > 0) {
    lines.push('', 'Non-Functional Requirements:');
    for (const grp of content.non_functional_requirements) {
      lines.push(`  ${grp.category}:`);
      for (const item of grp.items) {
        lines.push(`  - ${item}`);
      }
    }
  }

  if (content.constraints.length > 0) {
    lines.push('', 'Constraints:', ...content.constraints.map((item) => `- ${item}`));
  }

  if (content.assumptions.length > 0) {
    lines.push(
      '',
      'Assumptions (NOT confirmed requirements):',
      ...content.assumptions.map((item) => `- ${item}`)
    );
  }

  if (content.open_questions.length > 0) {
    lines.push('', 'Open Questions:', ...content.open_questions.map((item) => `- ${item}`));
  }

  if (content.important_decisions.length > 0) {
    lines.push(
      '',
      'Confirmed Decisions:',
      ...content.important_decisions.map((item) => `- ${item}`)
    );
  }

  return lines.join('\n');
}

export const REQUIREMENTS_JSON_SCHEMA_HINT = `{
  "project_overview": {
    "project_name": "string",
    "objective": "string",
    "problem": "string",
    "intended_outcome": "string"
  },
  "final_output": {
    "deliverable": "string (what is being produced, e.g. video script, business report, software build)",
    "structure": "string (sections, length, style cues such as B-roll notes)",
    "format": "string (preferred reading/download format, e.g. Word (.docx), PDF (.pdf), plain text (.txt))",
    "confirmed": false
  },
  "functional_requirements": ["string"],
  "non_functional_requirements": [
    { "category": "Performance | Security | Reliability | Scalability | Maintainability", "items": ["string"] }
  ],
  "constraints": ["string"],
  "assumptions": ["string (keep unconfirmed assumptions here, never as confirmed requirements)"],
  "open_questions": ["string (unresolved questions requiring owner input)"],
  "important_decisions": ["string (only decisions explicitly confirmed by the user)"]
}`;

export interface RequirementsCoverage {
  hasDraft: boolean;
  complete: string[];
  missing: string[];
  unconfirmed: string[];
  finalOutputStatus: 'missing' | 'unconfirmed' | 'confirmed';
  assumptionsCount: number;
  openQuestionsCount: number;
  decisionsCount: number;
}

export const MAX_COVERAGE_BLOCK_CHARS = 600;

/**
 * Computes section coverage from the latest draft or approved requirements
 * content so the Orchestrator can guide missing sections concisely.
 */
export function computeRequirementsCoverage(
  content: RequirementsContent | null | undefined
): RequirementsCoverage {
  if (!content) {
    return {
      hasDraft: false,
      complete: [],
      missing: [
        'project name',
        'objective',
        'problem',
        'intended outcome',
        'final output',
        'functional requirements',
        'non-functional requirements',
        'constraints',
        'decisions',
      ],
      unconfirmed: [],
      finalOutputStatus: 'missing',
      assumptionsCount: 0,
      openQuestionsCount: 0,
      decisionsCount: 0,
    };
  }

  const complete: string[] = [];
  const missing: string[] = [];
  const unconfirmed: string[] = [];

  const checkStr = (label: string, value: string | undefined) => {
    if (value && value.trim().length > 0) complete.push(label);
    else missing.push(label);
  };

  checkStr('project name', content.project_overview?.project_name);
  checkStr('objective', content.project_overview?.objective);
  checkStr('problem', content.project_overview?.problem);
  checkStr('intended outcome', content.project_overview?.intended_outcome);

  const hasFo = hasFinalOutputRequirement(content);
  const confirmedFo = isFinalOutputConfirmed(content);
  let finalOutputStatus: 'missing' | 'unconfirmed' | 'confirmed' = 'missing';
  if (!hasFo) {
    missing.push('final output');
  } else if (!confirmedFo) {
    finalOutputStatus = 'unconfirmed';
    unconfirmed.push('final output');
  } else {
    finalOutputStatus = 'confirmed';
    complete.push('final output');
  }

  if ((content.functional_requirements ?? []).length > 0) complete.push('functional requirements');
  else missing.push('functional requirements');

  if ((content.non_functional_requirements ?? []).length > 0) complete.push('non-functional requirements');
  else missing.push('non-functional requirements');

  if ((content.constraints ?? []).length > 0) complete.push('constraints');
  else missing.push('constraints');

  const assumptionsCount = (content.assumptions ?? []).length;
  const openQuestionsCount = (content.open_questions ?? []).length;
  const decisionsCount = (content.important_decisions ?? []).length;

  if (decisionsCount > 0) complete.push('decisions');
  else missing.push('decisions');

  return {
    hasDraft: true,
    complete,
    missing,
    unconfirmed,
    finalOutputStatus,
    assumptionsCount,
    openQuestionsCount,
    decisionsCount,
  };
}

export function formatRequirementsCoverageForContext(
  coverage: RequirementsCoverage,
  maxChars = MAX_COVERAGE_BLOCK_CHARS,
  uncoveredTopics?: readonly string[]
): string {
  const safeMax = Math.max(120, maxChars);
  const parts: string[] = [];
  if (uncoveredTopics && uncoveredTopics.length > 0) {
    parts.push(`Interview topics not yet covered: ${uncoveredTopics.join(', ')}`);
  }
  if (!coverage.hasDraft) {
    parts.push(
      'No requirements draft or approved version exists yet. Missing: project name, objective, problem, intended outcome, final output, functional requirements, non-functional requirements, constraints, decisions.'
    );
  } else {
    parts.push(
      `Complete: ${coverage.complete.length > 0 ? coverage.complete.join(', ') : 'none'}`,
      `Missing: ${coverage.missing.length > 0 ? coverage.missing.join(', ') : 'none'}`,
      `Unconfirmed: ${coverage.unconfirmed.length > 0 ? coverage.unconfirmed.join(', ') : 'none'}`,
      `Counts: ${coverage.assumptionsCount} assumption(s), ${coverage.openQuestionsCount} open question(s), ${coverage.decisionsCount} confirmed decision(s)`
    );
  }
  const text = parts.join('\n');
  if (text.length <= safeMax) return text;
  return `${text.slice(0, safeMax - 3).trimEnd()}...`;
}

export type InterviewTopicId =
  | 'audience'
  | 'scope'
  | 'size'
  | 'tone'
  | 'include_avoid'
  | 'premises'
  | 'sources'
  | 'done';

export interface InterviewTopic {
  id: InterviewTopicId;
  label: string;
  question: string;
  pattern: RegExp;
}

export const INTERVIEW_TOPICS: readonly InterviewTopic[] = [
  {
    id: 'audience',
    label: 'audience',
    question: 'Who is the target audience or reader, and how familiar are they with the topic?',
    pattern:
      /\b(audience|readers?|viewers?|users?|customers?|listeners?|executives?|beginners?|experts?|engineers?|developers?|stakeholders?|clients?|patients?|students?|non-?technical|general public|target group|who is this for)\b/i,
  },
  {
    id: 'scope',
    label: 'scope',
    question: 'What is in scope and out of scope for this deliverable?',
    pattern:
      /\b(scope|in[- ]scope|out[- ]of[- ]scope|focus on|only cover|boundaries|exclude|not covering|mvp|phase\s*1|modules?|features?\s*[:\-]|what to cover|what to build)\b/i,
  },
  {
    id: 'size',
    label: 'size',
    question:
      'What target length, duration, or size do you want (e.g., word count, minutes, pages, or number of sections)?',
    pattern:
      /\b(\d+\s*(?:words?|pages?|minutes?|mins?|hours?|secs?|seconds?|sections?|slides?|chapters?|bullets?|items?|steps?|screens?|endpoints?|k\s*words?)|length|duration|word count|how long|page count|short-?form|long-?form|brief|concise summary|detailed report|runtime|run time)\b/i,
  },
  {
    id: 'tone',
    label: 'tone',
    question:
      'What tone, style, or voice should it use (e.g., formal, conversational, technical, analytical, playful)?',
    pattern:
      /\b(tone|style|voice|formal|informal|casual|conversational|technical|academic|analytical|professional|friendly|playful|direct|blunt|witty|authoritative|plain[- ]language|simple english|persuasive|neutral|objective|editorial|narrative|cinematic|punchy|serious|educational)\b/i,
  },
  {
    id: 'include_avoid',
    label: 'include_avoid',
    question: 'Is there anything that must be included, avoided, or treated as a hard limit?',
    pattern:
      /\b(must include|should include|include|avoid|do not|don't|never|exclude|no jargon|omit|skip|leave out|stay away from|must not|cannot|can't|forbidden|taboo|required element|hard limit)\b/i,
  },
  {
    id: 'premises',
    label: 'premises',
    question:
      'Are there any underlying premises, constraints, or assumptions you want challenged or treated as fixed?',
    pattern:
      /\b(premise|premises|assum\w*|constraint|constraints|budget|deadline|timeline|trade-?off|fixed|given|non-?negotiable|risk|compliance|legal|regulatory|platform|tech stack|limited to|under \$|within \d+)\b/i,
  },
  {
    id: 'sources',
    label: 'sources',
    question:
      'Should the team use web research (you can turn it on before the run), will you provide documents or links, or should it use general knowledge only?',
    pattern:
      /\b(source|sources|cite|citation|citations|reference|references|attached|upload\w*|file|files|document|pdf|data|dataset|benchmark|paper|study|studies|link|url|official docs|primary source|proprietary|fact-?check|no hallucinat\w*|verify|web|search|browse|online|research|internet)\b/i,
  },
  {
    id: 'done',
    label: 'done',
    question: 'How will you know this deliverable is done and successful?',
    pattern:
      /\b(done|success|successful|outcome|goal|criteria|acceptance|measure|metric|kpi|ready when|ship|publish|approve|pass|sign[- ]off|definition of done|what success looks like|end result)\b/i,
  },
];

export const INTERVIEW_GATE_PRIORITY_IDS: readonly InterviewTopicId[] = [
  'size',
  'scope',
  'audience',
  'tone',
  'include_avoid',
  'premises',
  'sources',
  'done',
];

function collectConfirmedDraftText(content: RequirementsContent | null | undefined): string {
  if (!content) return '';
  const chunks: string[] = [
    content.project_overview?.project_name ?? '',
    content.project_overview?.objective ?? '',
    content.project_overview?.problem ?? '',
    content.project_overview?.intended_outcome ?? '',
    content.final_output?.deliverable ?? '',
    content.final_output?.structure ?? '',
    content.final_output?.format ?? '',
    ...(content.functional_requirements ?? []),
    ...(content.constraints ?? []),
    ...(content.important_decisions ?? []),
  ];
  for (const group of content.non_functional_requirements ?? []) {
    chunks.push(group.category ?? '', ...(group.items ?? []));
  }
  return chunks.filter(Boolean).join('\n');
}

export function getUncoveredInterviewTopics(
  userMessages: readonly string[],
  draftContent?: RequirementsContent | null
): InterviewTopic[] {
  const corpus = [
    ...userMessages.filter((m) => typeof m === 'string' && m.trim().length > 0),
    collectConfirmedDraftText(draftContent),
  ]
    .filter(Boolean)
    .join('\n');

  const hasParsedLength = draftContent ? parseLengthTarget(draftContent) !== null : false;

  return INTERVIEW_TOPICS.filter((topic) => {
    if (topic.id === 'size' && hasParsedLength) return false;
    return !topic.pattern.test(corpus);
  });
}

const USER_PROCEED_PATTERN =
  /\b(proceed|go ahead|draft it|just draft|write the draft|create the draft|make the draft|start drafting|that'?s enough|that is enough|that'?s all|move on|skip (?:the )?questions|ready to draft|draft now)\b/i;

export function userAskedToProceed(userMessages: readonly string[]): boolean {
  return userMessages.some((msg) => USER_PROCEED_PATTERN.test(msg));
}

export function pickInterviewGateQuestions(
  uncoveredTopics: readonly InterviewTopic[],
  limit = 3
): InterviewTopic[] {
  const byId = new Map(uncoveredTopics.map((t) => [t.id, t]));
  const ordered: InterviewTopic[] = [];
  for (const id of INTERVIEW_GATE_PRIORITY_IDS) {
    const match = byId.get(id);
    if (match) ordered.push(match);
    if (ordered.length >= limit) break;
  }
  return ordered;
}

const OVERLAP_STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her', 'was',
  'one', 'our', 'out', 'has', 'have', 'been', 'from', 'that', 'this', 'with', 'they',
  'will', 'would', 'there', 'their', 'what', 'about', 'which', 'when', 'make', 'like',
  'time', 'just', 'know', 'take', 'into', 'your', 'some', 'could', 'them', 'other',
  'than', 'then', 'only', 'also', 'more', 'very', 'any', 'such', 'over', 'most',
  'should', 'must', 'does', 'did', 'none', 'being', 'using', 'used', 'based', 'per',
  'without', 'specific', 'particular', 'general', 'standard', 'typical', 'normal',
]);

function normalizeContentTokens(text: string): Set<string> {
  const out = new Set<string>();
  const matches = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const raw of matches) {
    const isNumeric = /^\d+$/.test(raw);
    if (!isNumeric && raw.length < 3) continue;
    if (isNumeric && raw.length < 2) continue;
    if (OVERLAP_STOPWORDS.has(raw)) continue;
    const stemmed = !isNumeric && raw.length > 4 && raw.endsWith('s') ? raw.slice(0, -1) : raw;
    out.add(stemmed);
  }
  return out;
}

export function computeTokenOverlap(text: string, corpus: string): number {
  const textTokens = normalizeContentTokens(text);
  if (textTokens.size === 0) return 0;
  const corpusTokens = normalizeContentTokens(corpus);
  if (corpusTokens.size === 0) return 0;
  let hits = 0;
  for (const token of textTokens) {
    if (corpusTokens.has(token)) hits += 1;
  }
  return hits / textTokens.size;
}

const BOILERPLATE_ASSUMPTION_PATTERNS: readonly RegExp[] = [
  /\bno (?:strict |specific |hard |formal )?(?:external )?deadlines?\b/i,
  /\bno (?:strict |specific |hard )?(?:proprietary|external)\b.{0,30}\b(?:sources?|requirements?|data|constraints?)\b/i,
  /\bno (?:specific|strict|explicit|hard|special) .{0,40}\b(?:requirements?|constraints?|restrictions?|limitations?|deadlines?|budget|preferences?)\b/i,
  /\bno external (?:dependencies|constraints?|deadlines?|requirements?|sources?)\b/i,
  /\bassum(?:e|es|ed|ing) (?:no|standard|typical|default|normal)\b/i,
  /\bunless otherwise specified\b/i,
  /\bstandard (?:industry |best )?(?:practices?|conventions?|formats?|standards?)\b/i,
  /\bpublicly available (?:sources?|information|data)\b/i,
  /\bno (?:strict )?budget(?: constraints?| limits?)?\b/i,
  /\btypical (?:timeline|turnaround|schedule)\b/i,
  /\b(?:general|broad) audience\b/i,
];

export const BOILERPLATE_OVERLAP_THRESHOLD = 0.2;

export function filterBoilerplateAssumptions(
  content: RequirementsContent,
  userMessages: readonly string[]
): { content: RequirementsContent; removed: string[] } {
  const userCorpus = userMessages.join('\n');
  const kept: string[] = [];
  const removed: string[] = [];
  const openQuestions = [...content.open_questions];

  for (const assumption of content.assumptions) {
    const isBoilerplate = BOILERPLATE_ASSUMPTION_PATTERNS.some((re) => re.test(assumption));
    const overlap = computeTokenOverlap(assumption, userCorpus);
    if (isBoilerplate && overlap < BOILERPLATE_OVERLAP_THRESHOLD) {
      removed.push(assumption);
      const q = `Default assumption removed: ${assumption}. Please confirm or state it.`;
      if (!openQuestions.includes(q)) {
        openQuestions.push(q);
      }
    } else {
      kept.push(assumption);
    }
  }

  if (removed.length === 0) {
    return { content, removed };
  }

  return {
    content: {
      ...content,
      assumptions: kept,
      open_questions: openQuestions,
    },
    removed,
  };
}

export interface DraftThinnessFlag {
  id: 'functional_requirements' | 'length_target' | 'tone_style' | 'assumptions' | 'premises_constraints';
  label: string;
}

const TONE_PATTERN = INTERVIEW_TOPICS.find((t) => t.id === 'tone')!.pattern;
const PREMISES_PATTERN = INTERVIEW_TOPICS.find((t) => t.id === 'premises')!.pattern;

export function checkDraftThinness(
  content: RequirementsContent,
  mode?: FinalOutputMode
): DraftThinnessFlag[] {
  const flags: DraftThinnessFlag[] = [];

  if ((content.functional_requirements ?? []).length < 3) {
    flags.push({
      id: 'functional_requirements',
      label: 'fewer than 3 functional requirements',
    });
  }

  if (mode !== 'software_build' && parseLengthTarget(content) === null) {
    flags.push({
      id: 'length_target',
      label: 'no length or size target',
    });
  }

  const toneText = [
    content.final_output?.structure ?? '',
    content.project_overview?.objective ?? '',
    content.project_overview?.intended_outcome ?? '',
    ...(content.constraints ?? []),
    ...(content.important_decisions ?? []),
    ...(content.non_functional_requirements ?? []).flatMap((g) => [g.category, ...g.items]),
  ].join('\n');
  if (!TONE_PATTERN.test(toneText)) {
    flags.push({
      id: 'tone_style',
      label: 'no tone or style cues',
    });
  }

  if ((content.assumptions ?? []).length > 2) {
    flags.push({
      id: 'assumptions',
      label: 'more than 2 unconfirmed assumptions',
    });
  }

  const premisesText = [
    content.project_overview?.problem ?? '',
    ...(content.important_decisions ?? []),
  ].join('\n');
  if ((content.constraints ?? []).length === 0 && !PREMISES_PATTERN.test(premisesText)) {
    flags.push({
      id: 'premises_constraints',
      label: 'no premises or constraints',
    });
  }

  return flags;
}
