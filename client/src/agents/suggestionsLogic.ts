import type { RequirementRecord, TagRecord } from '@/db/types';
import { extractJsonBlock } from '@/orchestrator/requirementsLogic';
import { MAX_AGENTS_PER_PROJECT, MAX_SECONDARY_TAGS } from './prompt';

export interface ValidatedSuggestionPayload {
  agents: Array<{
    name: string;
    primary_tag: string;
    secondary_tags: string[];
    why: string;
  }>;
  notes: string;
}

const DUPLICATE_JUSTIFICATION_RE =
  /\b(duplicate|overlap|second|also|paired|independent|separate|dual|both|two|angle|perspective|lens|complement|distinct|split|focus)\b/i;

/**
 * Strictly validates orchestrator team-suggestion JSON:
 * - JSON only matching { agents: [{ name, primary_tag, secondary_tags, why }], notes }
 * - 2 to 6 agents
 * - Existing tag IDs only
 * - Max 2 secondary tags per agent (no duplicates, not same as primary)
 * - No duplicate agent names
 * - No duplicate primary tags unless explicitly justified in `why`
 */
export function validateTeamSuggestionJson(
  rawText: string,
  validTagIds: Set<string>
): { ok: true; payload: ValidatedSuggestionPayload } | { ok: false; errors: string[] } {
  const jsonText = extractJsonBlock(rawText);
  if (!jsonText) {
    return {
      ok: false,
      errors: ['Response must be valid JSON matching { "agents": [...], "notes": "..." }.'],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { ok: false, errors: ['Response contains invalid JSON syntax.'] };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errors: ['Top-level suggestion payload must be a JSON object.'] };
  }

  const obj = parsed as Record<string, unknown>;
  const errors: string[] = [];

  if (!Array.isArray(obj.agents)) {
    return { ok: false, errors: ['"agents" must be an array.'] };
  }

  if (obj.agents.length < 2 || obj.agents.length > MAX_AGENTS_PER_PROJECT) {
    errors.push(
      `"agents" must contain between 2 and ${MAX_AGENTS_PER_PROJECT} agents (received ${obj.agents.length}).`
    );
  }

  const seenNames = new Set<string>();
  const primarySeen = new Map<string, number>();
  const agents: ValidatedSuggestionPayload['agents'] = [];

  obj.agents.forEach((rawAgent, idx) => {
    const label = `agents[${idx}]`;
    if (!rawAgent || typeof rawAgent !== 'object' || Array.isArray(rawAgent)) {
      errors.push(`${label} must be an object.`);
      return;
    }
    const a = rawAgent as Record<string, unknown>;
    const name = typeof a.name === 'string' ? a.name.trim() : '';
    if (!name) {
      errors.push(`${label}.name must be a non-empty string.`);
    } else {
      const lower = name.toLowerCase();
      if (seenNames.has(lower)) {
        errors.push(`Duplicate agent name "${name}".`);
      }
      seenNames.add(lower);
    }

    const primary = typeof a.primary_tag === 'string' ? a.primary_tag.trim() : '';
    if (!primary) {
      errors.push(`${label}.primary_tag must be a non-empty string.`);
    } else if (!validTagIds.has(primary)) {
      errors.push(`${label}.primary_tag "${primary}" does not match any existing role tag ID.`);
    }

    const why = typeof a.why === 'string' ? a.why.trim() : '';
    if (!why) {
      errors.push(`${label}.why must be a non-empty justification string.`);
    }

    if (primary && validTagIds.has(primary)) {
      if (primarySeen.has(primary)) {
        if (!DUPLICATE_JUSTIFICATION_RE.test(why)) {
          errors.push(
            `Duplicate primary_tag "${primary}" on "${name || label}" must be explicitly justified in "why".`
          );
        }
      } else {
        primarySeen.set(primary, idx);
      }
    }

    const secondary: string[] = [];
    if (a.secondary_tags !== undefined) {
      if (!Array.isArray(a.secondary_tags)) {
        errors.push(`${label}.secondary_tags must be an array of tag ID strings.`);
      } else {
        if (a.secondary_tags.length > MAX_SECONDARY_TAGS) {
          errors.push(
            `${label}.secondary_tags exceeds the maximum of ${MAX_SECONDARY_TAGS} secondary tags.`
          );
        }
        a.secondary_tags.forEach((rawSec, sIdx) => {
          if (typeof rawSec !== 'string' || !rawSec.trim()) {
            errors.push(`${label}.secondary_tags[${sIdx}] must be a non-empty string.`);
            return;
          }
          const sec = rawSec.trim();
          if (!validTagIds.has(sec)) {
            errors.push(
              `${label}.secondary_tags[${sIdx}] "${sec}" does not match any existing role tag ID.`
            );
            return;
          }
          if (sec === primary) {
            errors.push(`${label}.secondary_tags[${sIdx}] "${sec}" cannot duplicate primary_tag.`);
            return;
          }
          if (secondary.includes(sec)) {
            errors.push(`${label}.secondary_tags[${sIdx}] "${sec}" is duplicated.`);
            return;
          }
          secondary.push(sec);
        });
      }
    }

    agents.push({
      name,
      primary_tag: primary,
      secondary_tags: secondary,
      why,
    });
  });

  const notes = typeof obj.notes === 'string' ? obj.notes.trim() : '';

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, payload: { agents, notes } };
}

/**
 * Deterministic test-mode stand-in using only real existing tag IDs.
 */
export function generateTestTeamSuggestionResponse(
  requirements: RequirementRecord,
  tags: TagRecord[]
): string {
  const available = new Set(tags.map((t) => t.id));
  const pick = (preferred: string[], fallbackIdx: number): string => {
    for (const id of preferred) {
      if (available.has(id)) return id;
    }
    return tags[fallbackIdx % tags.length]?.id ?? '';
  };

  const title = requirements.content.project_overview.project_name.toLowerCase();
  const isWriting = /script|video|story|content|article/.test(title);
  const isResearch = /research|study|fact|report|market/.test(title);

  const candidates = isWriting
    ? [
        {
          name: 'Lead Scriptwriter',
          primary_tag: pick(['script-writer'], 0),
          secondary_tags: [pick(['researcher'], 1)].filter(Boolean),
          why: 'Shapes narrative structure and aligns copy with the requirements objective.',
        },
        {
          name: 'Senior Editor',
          primary_tag: pick(['editor'], 1),
          secondary_tags: [pick(['simplifier'], 2)].filter(Boolean),
          why: 'Reviews pacing, clarity, and cuts unnecessary complexity.',
        },
        {
          name: 'Critical Reviewer',
          primary_tag: pick(['critic'], 2),
          secondary_tags: [pick(['fact-checker'], 3)].filter(Boolean),
          why: 'Challenges unsupported claims and guards against blind spots.',
        },
      ]
    : isResearch
      ? [
          {
            name: 'Lead Researcher',
            primary_tag: pick(['researcher'], 0),
            secondary_tags: [pick(['market-analyst'], 1)].filter(Boolean),
            why: 'Synthesizes findings and covers evidence gathering.',
          },
          {
            name: 'Fact Verifier',
            primary_tag: pick(['fact-checker'], 1),
            secondary_tags: [pick(['assumption-hunter'], 2)].filter(Boolean),
            why: 'Challenges hidden assumptions and validates source claims.',
          },
          {
            name: 'Devil’s Advocate',
            primary_tag: pick(['critic'], 2),
            secondary_tags: [pick(['simplifier'], 3)].filter(Boolean),
            why: 'Tests conclusions from an opposing perspective.',
          },
        ]
      : [
          {
            name: 'Lead Architect',
            primary_tag: pick(['system-architect'], 0),
            secondary_tags: [pick(['simplifier'], 1)].filter(Boolean),
            why: 'Owns overall module boundaries, data flow, and trade-offs.',
          },
          {
            name: 'Backend & Data Reviewer',
            primary_tag: pick(['backend-specialist'], 1),
            secondary_tags: [pick(['database-specialist'], 2)].filter(Boolean),
            why: 'Evaluates persistence rules, validation, and reliability.',
          },
          {
            name: 'Frontend Reviewer',
            primary_tag: pick(['frontend-specialist'], 2),
            secondary_tags: [pick(['editor'], 3)].filter(Boolean),
            why: 'Focuses on clear workflows, usability, and safe rendering.',
          },
          {
            name: 'Risk Critic',
            primary_tag: pick(['critic'], 3),
            secondary_tags: [pick(['assumption-hunter'], 4)].filter(Boolean),
            why: 'Surfaces unstated assumptions and concrete failure modes.',
          },
        ];

  const cleaned = candidates
    .filter((c) => c.primary_tag)
    .map((c) => ({
      ...c,
      secondary_tags: Array.from(
        new Set(c.secondary_tags.filter((s) => s !== c.primary_tag))
      ).slice(0, MAX_SECONDARY_TAGS),
    }));

  return JSON.stringify(
    {
      agents: cleaned,
      notes: `Suggested in test mode from requirements v${requirements.version} (${requirements.status}) using existing role tags.`,
    },
    null,
    2
  );
}

export interface ApprovedSuggestionValidationResult {
  ok: boolean;
  errors: string[];
  teamSizeWarning: string | null;
  slots: Array<{
    name: string;
    primary_tag: string | null;
    secondary_tags: string[];
  }>;
}

/**
 * Re-validates approved team suggestions after user edits before applying.
 * Rejects empty lists, duplicate names (case-insensitive), too many secondary
 * tags, or secondary tags duplicating the primary tag.
 * Warns (without blocking) if fewer than 2 agents are approved.
 */
export function validateApprovedSuggestions(
  approvedAgents: Array<{
    name: string;
    primary_tag: string;
    secondary_tags: string[];
    approved: boolean;
    rejected: boolean;
  }>
): ApprovedSuggestionValidationResult {
  const selected = approvedAgents
    .filter((a) => a.approved && !a.rejected)
    .slice(0, MAX_AGENTS_PER_PROJECT);

  const errors: string[] = [];
  if (selected.length === 0) {
    return {
      ok: false,
      errors: ['Approve at least one suggested agent before applying.'],
      teamSizeWarning: null,
      slots: [],
    };
  }

  const seenNames = new Set<string>();
  const slots: ApprovedSuggestionValidationResult['slots'] = [];

  selected.forEach((a, idx) => {
    const name = a.name.trim() || `Agent ${idx + 1}`;
    const lower = name.toLowerCase();
    if (seenNames.has(lower)) {
      errors.push(`Duplicate agent name "${name}". Rename one before applying.`);
    }
    seenNames.add(lower);

    const primary = a.primary_tag ? a.primary_tag.trim() : null;
    const rawSec = Array.isArray(a.secondary_tags) ? a.secondary_tags : [];
    if (rawSec.length > MAX_SECONDARY_TAGS) {
      errors.push(
        `"${name}" has ${rawSec.length} secondary tags (max ${MAX_SECONDARY_TAGS}).`
      );
    }

    const seenSec = new Set<string>();
    const cleanSec: string[] = [];
    for (const s of rawSec) {
      const trimmed = s.trim();
      if (!trimmed) continue;
      if (trimmed === primary) {
        errors.push(`"${name}" lists "${trimmed}" as both primary and secondary tag.`);
        continue;
      }
      if (seenSec.has(trimmed)) {
        errors.push(`"${name}" duplicates secondary tag "${trimmed}".`);
        continue;
      }
      seenSec.add(trimmed);
      cleanSec.push(trimmed);
    }

    slots.push({
      name,
      primary_tag: primary,
      secondary_tags: cleanSec.slice(0, MAX_SECONDARY_TAGS),
    });
  });

  const teamSizeWarning =
    selected.length < 2
      ? 'Only 1 agent is approved. A collaboration run requires at least 2 ready agents.'
      : null;

  return {
    ok: errors.length === 0,
    errors,
    teamSizeWarning,
    slots,
  };
}

