import type { AgentRecord, TagRecord } from '@/db/types';

export const MAX_AGENTS_PER_PROJECT = 6;
export const MAX_SECONDARY_TAGS = 2;

export function enforceTagSelection(
  primaryTag: string | null,
  secondaryTags: string[]
): { primaryTag: string | null; secondaryTags: string[] } {
  const cleanPrimary = primaryTag && primaryTag.trim().length > 0 ? primaryTag.trim() : null;
  const deduped: string[] = [];
  for (const raw of secondaryTags) {
    const id = raw.trim();
    if (!id) continue;
    if (id === cleanPrimary) continue;
    if (deduped.includes(id)) continue;
    if (deduped.length >= MAX_SECONDARY_TAGS) {
      throw new Error(`An agent can have at most ${MAX_SECONDARY_TAGS} secondary tags.`);
    }
    deduped.push(id);
  }
  return { primaryTag: cleanPrimary, secondaryTags: deduped };
}

/**
 * Pure system prompt assembler shared by live agent calls and the
 * "View system prompt" inspector panel.
 */
export function buildSystemPrompt(
  agent: Pick<AgentRecord, 'name' | 'kind' | 'primary_tag' | 'secondary_tags'>,
  tagsById: Map<string, TagRecord> | Record<string, TagRecord>,
  agentRules: string,
  orchestratorPrompt = ''
): string {
  if (agent.kind === 'orchestrator') {
    const trimmedPrompt = orchestratorPrompt.trim();
    return [
      `You are "${agent.name}", the Orchestrator for this project.`,
      '',
      trimmedPrompt || 'Coordinate the agent team and report honestly.',
    ].join('\n');
  }

  const getTag = (id: string | null): TagRecord | undefined => {
    if (!id) return undefined;
    return tagsById instanceof Map ? tagsById.get(id) : tagsById[id];
  };

  const primary = getTag(agent.primary_tag);
  const secondaries = agent.secondary_tags
    .slice(0, MAX_SECONDARY_TAGS)
    .map((id) => getTag(id))
    .filter((t): t is TagRecord => Boolean(t));

  const assignedTags: TagRecord[] = [];
  if (primary) assignedTags.push(primary);
  assignedTags.push(...secondaries);

  const sections: string[] = [];
  sections.push(`# Identity\nYou are ${agent.name}, a specialist member of the Conclave team.`);

  if (primary) {
    sections.push(
      [
        `# Primary Role: ${primary.name} (${primary.category})`,
        `Mission: ${primary.mission}`,
        '',
        'Focus Areas:',
        ...primary.focus_areas.map((item) => `- ${item}`),
        '',
        `Output Format:\n${primary.output_format}`,
      ].join('\n')
    );
  } else {
    sections.push('# Primary Role\nNo primary role tag is assigned yet.');
  }

  if (secondaries.length > 0) {
    const secondaryBlocks = secondaries.map((tag) =>
      [
        `## Secondary Role: ${tag.name} (${tag.category})`,
        `Mission: ${tag.mission}`,
        'Focus Areas:',
        ...tag.focus_areas.map((item) => `- ${item}`),
      ].join('\n')
    );
    sections.push(`# Secondary Perspectives\n${secondaryBlocks.join('\n\n')}`);
  }

  // Always include challenges and out_of_scope for EVERY assigned tag
  if (assignedTags.length > 0) {
    const challengeLines: string[] = [];
    const outOfScopeLines: string[] = [];
    for (const tag of assignedTags) {
      for (const c of tag.challenges) {
        challengeLines.push(`- [${tag.name}] ${c}`);
      }
      for (const o of tag.out_of_scope) {
        outOfScopeLines.push(`- [${tag.name}] ${o}`);
      }
    }

    sections.push(
      `# What You Must Challenge\n${challengeLines.join('\n')}`
    );
    sections.push(
      `# Out of Scope (Defer to Other Roles)\n${outOfScopeLines.join('\n')}`
    );
  }

  const trimmedRules = agentRules.trim();
  if (trimmedRules) {
    sections.push(`# Shared Team Rules\n${trimmedRules}`);
  }

  return sections.join('\n\n');
}
