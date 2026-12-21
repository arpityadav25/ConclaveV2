import type {
  FinalOutputRequirement,
  NonFunctionalRequirementGroup,
  RequirementsContent,
} from '@/db/types';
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
  maxChars = MAX_COVERAGE_BLOCK_CHARS
): string {
  const safeMax = Math.max(120, maxChars);
  let text: string;
  if (!coverage.hasDraft) {
    text =
      'No requirements draft or approved version exists yet. Missing: project name, objective, problem, intended outcome, final output, functional requirements, non-functional requirements, constraints, decisions.';
  } else {
    const lines = [
      `Complete: ${coverage.complete.length > 0 ? coverage.complete.join(', ') : 'none'}`,
      `Missing: ${coverage.missing.length > 0 ? coverage.missing.join(', ') : 'none'}`,
      `Unconfirmed: ${coverage.unconfirmed.length > 0 ? coverage.unconfirmed.join(', ') : 'none'}`,
      `Counts: ${coverage.assumptionsCount} assumption(s), ${coverage.openQuestionsCount} open question(s), ${coverage.decisionsCount} confirmed decision(s)`,
    ];
    text = lines.join('\n');
  }
  if (text.length <= safeMax) return text;
  return `${text.slice(0, safeMax - 3).trimEnd()}...`;
}
