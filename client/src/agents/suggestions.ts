import { db, tagSuggestionsSettingKey, getSetting, SETTING_KEYS } from '@/db';
import type {
  ModelRecord,
  RequirementRecord,
  TagRecord,
  TeamPresetAgentSlot,
  TeamSuggestionAgent,
  TeamSuggestionDraft,
} from '@/db/types';
import { callAgentModel, type CallAgentModelDeps } from '@/engine/callAgentModel';
import { resolveContextWindow } from '@/engine/context';
import { hasUsableFallbackModel } from '@/engine/failover';
import { withProjectOperationLock } from '@/engine/locks';
import { wrapUntrustedData } from '@/engine/untrusted';
import { getCollabTestMode } from '@/engine/runSettings';
import { estimateTokens } from '@/orchestrator/context';
import { formatRequirementsForContext } from '@/orchestrator/requirementsLogic';
import { listRequirementsVersions } from '@/orchestrator/requirements';
import { applySlotsToProject } from '@/presets';
import { DEFAULT_ORCHESTRATOR_PROMPT } from '@seed/index';
import { buildSystemPrompt, MAX_AGENTS_PER_PROJECT, MAX_SECONDARY_TAGS } from './prompt';
import { listProjectAgents } from './index';
import {
  generateTestTeamSuggestionResponse,
  validateApprovedSuggestions,
  validateTeamSuggestionJson,
  type ValidatedSuggestionPayload,
} from './suggestionsLogic';

export {
  generateTestTeamSuggestionResponse,
  validateApprovedSuggestions,
  validateTeamSuggestionJson,
  type ValidatedSuggestionPayload,
};

export async function loadSuggestionDraft(
  projectId: string
): Promise<TeamSuggestionDraft | null> {
  const row = await db.settings.get(tagSuggestionsSettingKey(projectId));
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as TeamSuggestionDraft;
    if (!parsed || !Array.isArray(parsed.agents)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function saveSuggestionDraft(draft: TeamSuggestionDraft): Promise<void> {
  await db.settings.put({
    key: tagSuggestionsSettingKey(draft.project_id),
    value: JSON.stringify(draft),
    updated_at: Date.now(),
  });
}

export async function clearSuggestionDraft(projectId: string): Promise<void> {
  await db.settings.delete(tagSuggestionsSettingKey(projectId));
}

export async function getLatestProjectRequirements(
  projectId: string
): Promise<RequirementRecord | null> {
  const versions = await listRequirementsVersions(projectId);
  return versions[0] ?? null;
}

export async function suggestTeamWithOrchestrator(
  projectId: string,
  options: {
    onStatus?: (msg: string) => void;
    signal?: AbortSignal;
    deps?: CallAgentModelDeps;
  } = {}
): Promise<TeamSuggestionDraft> {
  return withProjectOperationLock(
    `team-suggest:${projectId}`,
    'Team suggestion generation',
    async () => {
      const [latestReq, tags, agents, orchPrompt, testMode, allModels] = await Promise.all([
        getLatestProjectRequirements(projectId),
        db.tags.toArray(),
        listProjectAgents(projectId),
        getSetting(SETTING_KEYS.ORCHESTRATOR_PROMPT),
        getCollabTestMode(),
        db.models.toArray(),
      ]);

      if (!latestReq) {
        throw new Error('Create or approve project requirements before requesting team suggestions.');
      }
      if (tags.length === 0) {
        throw new Error('Add at least one role tag before requesting team suggestions.');
      }

      const orchestrator = agents.find((a) => a.kind === 'orchestrator');
      if (!orchestrator) {
        throw new Error('Orchestrator slot not found for this project.');
      }

      const orchestratorModel: ModelRecord | null =
        (orchestrator.model_id ? allModels.find((m) => m.id === orchestrator.model_id) : null) ?? null;

      if (!testMode && !orchestratorModel && !hasUsableFallbackModel(orchestrator, allModels)) {
        throw new Error(
          orchestrator.model_id
            ? 'The Orchestrator model no longer exists and no usable fallback model is configured. Reassign a model on the Agents page.'
            : 'Assign a model to the Orchestrator before requesting team suggestions (or enable test mode in Settings).'
        );
      }

      const testModel: ModelRecord = orchestratorModel ?? {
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

      const validTagIds = new Set(tags.map((t) => t.id));
      const tagCatalogText = tags
        .map((t) => `- ${t.id} (${t.category}): ${t.name} — ${t.mission}`)
        .join('\n');
      const reqText = formatRequirementsForContext(latestReq.content);

      const effectiveDeps: CallAgentModelDeps = testMode
        ? {
            loadModels: async () => [testModel],
            invokeModel: async () => {
              const text = generateTestTeamSuggestionResponse(latestReq, tags);
              return {
                text,
                usage: { inputTokens: 80, outputTokens: 120, totalTokens: 200 },
                modelId: testModel.id,
                modelDisplayName: testModel.display_name,
                latencyMs: 5,
                error: null,
              };
            },
            ...(options.deps ?? {}),
          }
        : options.deps ?? {};

      let validationFeedback = '';
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        options.onStatus?.(
          attempt === 1
            ? 'Asking Orchestrator for team suggestions...'
            : 'Retrying team suggestions with validation error...'
        );

        const sysPrompt = [
          buildSystemPrompt(orchestrator, {}, '', orchPrompt ?? DEFAULT_ORCHESTRATOR_PROMPT),
          '',
          'Recommend a balanced specialist team for this project using ONLY existing tag IDs from the catalog below.',
          'Return JSON ONLY with this exact shape:',
          '{ "agents": [{ "name": "...", "primary_tag": "<tag-id>", "secondary_tags": ["<tag-id>"], "why": "..." }], "notes": "..." }',
          `Rules: 2 to ${MAX_AGENTS_PER_PROJECT} agents; max ${MAX_SECONDARY_TAGS} secondary tags per agent; no duplicate agent names; no duplicate primary_tag unless explicitly justified in "why"; use only tag IDs from the catalog.`,
        ].join('\n');

        const userPrompt = [
          wrapUntrustedData(`Project Requirements (v${latestReq.version}, ${latestReq.status})`, reqText),
          '',
          wrapUntrustedData('Available Role Tag Catalog', tagCatalogText),
          validationFeedback
            ? `\n${wrapUntrustedData('Previous Output Validation Errors', validationFeedback)}\nFix every error and return valid JSON only.`
            : '',
        ]
          .filter(Boolean)
          .join('\n');

        const minTokens = estimateTokens(sysPrompt) + estimateTokens(userPrompt) + 64;

        const callRes = await callAgentModel({
          agent: orchestrator,
          initialModel: testMode ? testModel : orchestratorModel,
          round: null,
          step: 'tag_suggestions',
          signal: options.signal,
          onStatus: options.onStatus,
          deps: effectiveDeps,
          getMinimumContextTokens: () => minTokens,
          buildRequest: (model) => {
            const win = resolveContextWindow(model, testMode);
            const budget = Math.floor(win * 0.8);
            if (minTokens > budget) {
              return {
                ok: false,
                error: `Context window too small for team suggestion prompt (${minTokens} tokens > ${budget} budget).`,
              };
            }
            return {
              ok: true,
              messages: [
                { role: 'system', content: sysPrompt },
                { role: 'user', content: userPrompt },
              ],
              brief: {
                estimated_tokens: minTokens,
                context_window: win,
                trimmed_sections: [],
              },
            };
          },
        });

        if (callRes.kind !== 'ok') {
          throw new Error(
            callRes.kind === 'aborted' ? 'Team suggestion cancelled.' : callRes.error.message
          );
        }

        const validated = validateTeamSuggestionJson(callRes.result.text, validTagIds);
        if (validated.ok) {
          const draft: TeamSuggestionDraft = {
            project_id: projectId,
            requirements_version: latestReq.version,
            agents: validated.payload.agents.map((a, idx) => ({
              id: `sug-${idx + 1}-${crypto.randomUUID().slice(0, 6)}`,
              name: a.name,
              primary_tag: a.primary_tag,
              secondary_tags: a.secondary_tags,
              why: a.why,
              approved: true,
              rejected: false,
            })),
            notes: validated.payload.notes,
            model_used: callRes.model.display_name,
            created_at: Date.now(),
          };
          await saveSuggestionDraft(draft);
          return draft;
        }

        validationFeedback = validated.errors.join('\n');
        if (attempt === 2) {
          throw new Error(
            `Orchestrator returned invalid team suggestion JSON after retry: ${validated.errors.join(' ')}`
          );
        }
      }

      throw new Error('Failed to generate team suggestions.');
    }
  );
}

export async function applyApprovedSuggestions(
  projectId: string,
  approvedAgents: TeamSuggestionAgent[]
): Promise<{
  missingTagWarnings: string[];
  teamSizeWarning: string | null;
  appliedCount: number;
}> {
  const checked = validateApprovedSuggestions(approvedAgents);
  if (!checked.ok) {
    throw new Error(checked.errors.join(' '));
  }

  const res = await applySlotsToProject(projectId, checked.slots as TeamPresetAgentSlot[]);
  await clearSuggestionDraft(projectId);
  return {
    ...res,
    teamSizeWarning: checked.teamSizeWarning,
  };
}
