import type { AgentRecord, TeamPresetAgentSlot, TeamPresetRecord } from '@/db/types';
import { MAX_AGENTS_PER_PROJECT, MAX_SECONDARY_TAGS } from '@/agents/prompt';
import { slugifyTagId } from '@/tags/schema';

export interface TeamPresetInput {
  id: string;
  name: string;
  description: string;
  agents: TeamPresetAgentSlot[];
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function slugifyPresetId(name: string): string {
  return slugifyTagId(name) || `preset-${Date.now()}`;
}

export function validatePresetObject(
  raw: unknown
): { ok: true; preset: TeamPresetInput } | { ok: false; errors: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Preset entry must be a JSON object.'] };
  }

  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!id || !SLUG_RE.test(id)) {
    errors.push('"id" must be a non-empty lowercase slug (letters, digits, and hyphens only).');
  }

  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name) {
    errors.push('"name" must be a non-empty string.');
  }

  const description = typeof obj.description === 'string' ? obj.description.trim() : '';

  const rawAgents = obj.agents;
  const agents: TeamPresetAgentSlot[] = [];
  if (!Array.isArray(rawAgents) || rawAgents.length === 0) {
    errors.push('"agents" must be a non-empty array of agent slots.');
  } else {
    if (rawAgents.length > MAX_AGENTS_PER_PROJECT) {
      errors.push(`"agents" cannot contain more than ${MAX_AGENTS_PER_PROJECT} slots.`);
    }
    rawAgents.forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push(`"agents[${idx}]" must be an object.`);
        return;
      }
      const a = entry as Record<string, unknown>;
      const aName = typeof a.name === 'string' ? a.name.trim() : '';
      if (!aName) {
        errors.push(`"agents[${idx}].name" must be a non-empty string.`);
      }
      const primary =
        a.primary_tag === null || a.primary_tag === undefined || a.primary_tag === ''
          ? null
          : typeof a.primary_tag === 'string'
            ? a.primary_tag.trim()
            : '__INVALID__';
      if (primary === '__INVALID__') {
        errors.push(`"agents[${idx}].primary_tag" must be a string or null.`);
      }

      const secondary: string[] = [];
      if (a.secondary_tags !== undefined) {
        if (!Array.isArray(a.secondary_tags)) {
          errors.push(`"agents[${idx}].secondary_tags" must be an array of strings.`);
        } else {
          if (a.secondary_tags.length > MAX_SECONDARY_TAGS) {
            errors.push(
              `"agents[${idx}].secondary_tags" cannot contain more than ${MAX_SECONDARY_TAGS} tags.`
            );
          }
          a.secondary_tags.forEach((s, sIdx) => {
            if (typeof s !== 'string' || !s.trim()) {
              errors.push(`"agents[${idx}].secondary_tags[${sIdx}]" must be a non-empty string.`);
            } else {
              const trimmed = s.trim();
              if (trimmed !== primary && !secondary.includes(trimmed)) {
                secondary.push(trimmed);
              }
            }
          });
        }
      }

      agents.push({
        name: aName,
        primary_tag: primary === '__INVALID__' ? null : primary,
        secondary_tags: secondary.slice(0, MAX_SECONDARY_TAGS),
      });
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    preset: { id, name, description, agents },
  };
}

export function parsePresetImportJson(
  fileName: string,
  rawText: string
): { presets: TeamPresetInput[]; errors: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { presets: [], errors: [`${fileName}: Invalid JSON syntax.`] };
  }

  const items = Array.isArray(parsed) ? parsed : [parsed];
  if (items.length === 0) {
    return { presets: [], errors: [`${fileName}: JSON array is empty.`] };
  }

  const presets: TeamPresetInput[] = [];
  const errors: string[] = [];

  items.forEach((item, idx) => {
    const label = Array.isArray(parsed) ? `${fileName} [item ${idx + 1}]` : fileName;
    const res = validatePresetObject(item);
    if (res.ok) {
      presets.push(res.preset);
    } else {
      errors.push(`${label}: ${res.errors.join(' ')}`);
    }
  });

  return { presets, errors };
}

export function formatPresetExportJson(preset: TeamPresetRecord): string {
  return JSON.stringify(
    {
      id: preset.id,
      name: preset.name,
      description: preset.description,
      agents: preset.agents.map((a) => ({
        name: a.name,
        primary_tag: a.primary_tag,
        secondary_tags: a.secondary_tags.slice(0, MAX_SECONDARY_TAGS),
      })),
    },
    null,
    2
  );
}

export interface SlotApplyPlan {
  toUpdate: AgentRecord[];
  toCreate: Array<{
    name: string;
    primary_tag: string | null;
    secondary_tags: string[];
    position: number;
  }>;
  toRemove: AgentRecord[];
  missingTagWarnings: string[];
  overwriteSummary: string[];
}

/**
 * Computes the deterministic plan to apply preset or suggested slots onto a project's
 * specialist agents.
 * - Never changes model_id or fallback_model_ids on existing slots.
 * - Enforces MAX_AGENTS_PER_PROJECT and MAX_SECONDARY_TAGS.
 * - Skips missing tag IDs with visible warnings.
 */
export function applyPresetToSlotsPure(
  existingAgents: AgentRecord[],
  incomingSlots: TeamPresetAgentSlot[],
  validTagIds: Set<string>,
  now = Date.now()
): SlotApplyPlan {
  const existingSpecialists = existingAgents
    .filter((a) => a.kind === 'agent')
    .sort((a, b) => a.position - b.position);

  const clampedSlots = incomingSlots.slice(0, MAX_AGENTS_PER_PROJECT);
  const missingTagWarnings: string[] = [];
  const sanitizedSlots: TeamPresetAgentSlot[] = clampedSlots.map((slot, idx) => {
    const label = slot.name.trim() || `Agent ${idx + 1}`;
    let primary = slot.primary_tag ? slot.primary_tag.trim() : null;
    if (primary && !validTagIds.has(primary)) {
      missingTagWarnings.push(
        `${label}: skipped missing primary tag "${primary}".`
      );
      primary = null;
    }

    const secondary: string[] = [];
    for (const rawSec of slot.secondary_tags ?? []) {
      const sec = rawSec.trim();
      if (!sec || sec === primary || secondary.includes(sec)) continue;
      if (!validTagIds.has(sec)) {
        missingTagWarnings.push(
          `${label}: skipped missing secondary tag "${sec}".`
        );
        continue;
      }
      if (secondary.length < MAX_SECONDARY_TAGS) {
        secondary.push(sec);
      }
    }

    return {
      name: label,
      primary_tag: primary,
      secondary_tags: secondary,
    };
  });

  const toUpdate: AgentRecord[] = [];
  const toCreate: SlotApplyPlan['toCreate'] = [];
  const toRemove: AgentRecord[] = [];
  const overwriteSummary: string[] = [];

  for (let i = 0; i < sanitizedSlots.length; i += 1) {
    const incoming = sanitizedSlots[i];
    const current = existingSpecialists[i];
    if (current) {
      toUpdate.push({
        ...current,
        name: incoming.name,
        primary_tag: incoming.primary_tag,
        secondary_tags: incoming.secondary_tags,
        // Preserve model_id and fallback_model_ids strictly untouched
        model_id: current.model_id,
        fallback_model_ids: current.fallback_model_ids,
        updated_at: now,
      });
      overwriteSummary.push(
        `Slot ${current.position}: "${current.name}" -> "${incoming.name}" (${incoming.primary_tag ?? 'no primary tag'}${incoming.secondary_tags.length > 0 ? ` + ${incoming.secondary_tags.join(', ')}` : ''}; model unchanged)`
      );
    } else {
      const position = i + 1;
      toCreate.push({
        name: incoming.name,
        primary_tag: incoming.primary_tag,
        secondary_tags: incoming.secondary_tags,
        position,
      });
      overwriteSummary.push(
        `New Slot ${position}: "${incoming.name}" (${incoming.primary_tag ?? 'no primary tag'}${incoming.secondary_tags.length > 0 ? ` + ${incoming.secondary_tags.join(', ')}` : ''})`
      );
    }
  }

  for (let i = sanitizedSlots.length; i < existingSpecialists.length; i += 1) {
    const extra = existingSpecialists[i];
    toRemove.push(extra);
    overwriteSummary.push(
      `Remove extra Slot ${extra.position}: "${extra.name}"`
    );
  }

  return {
    toUpdate,
    toCreate,
    toRemove,
    missingTagWarnings,
    overwriteSummary,
  };
}

/**
 * Throws if the serialized collaboration run state indicates a run is currently
 * running or paused (team presets/suggestions cannot replace slots mid-run).
 */
export function assertPresetApplyAllowed(runStateRaw: string | null | undefined): void {
  if (!runStateRaw) return;
  let parsed: { status?: string } | null = null;
  try {
    parsed = JSON.parse(runStateRaw) as { status?: string };
  } catch {
    return;
  }
  if (parsed?.status === 'running' || parsed?.status === 'paused') {
    throw new Error(
      `Cannot apply team slots while the collaboration run is ${parsed.status}. Stop or finish the run first.`
    );
  }
}

