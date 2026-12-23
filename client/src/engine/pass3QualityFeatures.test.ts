import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

if (!globalThis.crypto) {
  const { webcrypto } = await import('node:crypto');
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
}

const SEED_STUB_URL =
  'data:text/javascript,' +
  encodeURIComponent(
    'export const DEFAULT_ORCHESTRATOR_PROMPT = "Test orchestrator prompt";\n' +
      'export const DEFAULT_AGENT_RULES = "Test agent rules";\n' +
      'export const SEED_TAGS = [];\n' +
      'export const SEED_PRESETS = [];\n'
  );

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@seed/index' || specifier.endsWith('/client/seed/index.ts')) {
      return { url: SEED_STUB_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('/client/seed/index.ts') || url.endsWith('.md?raw')) {
      return {
        format: 'module',
        source: url.endsWith('.md?raw')
          ? 'export default "Test prompt";'
          : 'export const DEFAULT_ORCHESTRATOR_PROMPT = "Test orchestrator prompt";\n' +
            'export const DEFAULT_AGENT_RULES = "Test agent rules";\n' +
            'export const SEED_TAGS = [];\n' +
            'export const SEED_PRESETS = [];\n',
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { db, collabRunSettingKey } = await import('@/db');
const {
  hasConsistencyRiskBrief,
  isFactualOrResearchBrief,
  resolveEffectiveRequiredLenses,
} = await import('./depth');
const {
  applyClaimSofteningReplacements,
  buildClaimsSofteningContext,
  parseAndValidateClaimsSoftening,
  softenFlaggedClaims,
} = await import('./claimsAudit');
const { computeProjectTokenTotals } = await import('./projectTokens');

type ClaimAuditItem = import('@/db/types').ClaimAuditItem;
type FinalOutputRecord = import('@/db/types').FinalOutputRecord;
type ModelRecord = import('@/db/types').ModelRecord;

const sampleFlaggedItems: ClaimAuditItem[] = [
  {
    id: 'C-1',
    quote: 'This policy proves a 47% drop in wait times nationwide.',
    kind: 'percentage',
    issue: 'overstated',
    explanation: 'No cited source supports an exact 47% figure or causal proof.',
    suggested_fix: 'Soften the wording and avoid asserting an unverified percentage.',
    confidence: 'high',
  },
  {
    id: 'C-2',
    quote: 'Every major agency adopted the standard by 2024.',
    kind: 'year',
    issue: 'unverifiable',
    explanation: 'Universal adoption claim is unverifiable without sources.',
    suggested_fix: 'Replace universal phrasing with softer scope.',
    confidence: 'medium',
  },
];

test('isFactualOrResearchBrief and resolveEffectiveRequiredLenses detect factual/research briefs without altering Quick or explicit overrides', () => {
  const navalBrief =
    'Research modern operational tactics used by the Indian Navy using credible open-source defense research and historical naval doctrine.';
  const youtubeBrief =
    'Write an objective documentary explainer script exploring historical causes and statistical trends in cosmetic surgery.';
  const softwareBrief =
    'Build a React dashboard with drag-and-drop task cards and dark mode toggle for personal reminders.';

  assert.equal(isFactualOrResearchBrief(navalBrief), true);
  assert.equal(isFactualOrResearchBrief(youtubeBrief), true);
  assert.equal(isFactualOrResearchBrief(softwareBrief), false);

  assert.equal(
    hasConsistencyRiskBrief(
      'Keep timeline under 6 weeks, budget below $20,000, and ensure milestones align with the 1500 words report.'
    ),
    true
  );
  assert.equal(hasConsistencyRiskBrief(softwareBrief), false);

  // Quick never auto-adds lenses
  assert.deepEqual(
    resolveEffectiveRequiredLenses({
      depth: 'quick',
      baseLenses: [],
      briefText: navalBrief,
    }),
    { lenses: [], autoAdded: [] }
  );

  // Standard auto-adds claims for factual/research brief
  assert.deepEqual(
    resolveEffectiveRequiredLenses({
      depth: 'standard',
      baseLenses: ['coverage'],
      briefText: navalBrief,
    }),
    { lenses: ['coverage', 'claims'], autoAdded: ['claims'] }
  );

  // Deep can auto-add both claims and consistency when requested
  assert.deepEqual(
    resolveEffectiveRequiredLenses({
      depth: 'deep',
      baseLenses: ['coverage', 'premises'],
      briefText: `${navalBrief} Ensure recommendations must match the 1400 words target length and remain consistent.`,
      autoDetectConsistency: true,
    }),
    {
      lenses: ['coverage', 'premises', 'claims', 'consistency'],
      autoAdded: ['claims', 'consistency'],
    }
  );

  // Explicit override disables auto-adding
  assert.deepEqual(
    resolveEffectiveRequiredLenses({
      depth: 'standard',
      baseLenses: ['coverage'],
      briefText: navalBrief,
      explicitOverride: true,
    }),
    { lenses: ['coverage'], autoAdded: [] }
  );

  // Software brief leaves Standard at ['coverage']
  assert.deepEqual(
    resolveEffectiveRequiredLenses({
      depth: 'standard',
      baseLenses: ['coverage'],
      briefText: softwareBrief,
    }),
    { lenses: ['coverage'], autoAdded: [] }
  );
});

test('buildClaimsSofteningContext, parseAndValidateClaimsSoftening, and applyClaimSofteningReplacements enforce safety rules and keep unflagged text intact', () => {
  const deliverable = [
    '# Policy Brief',
    '',
    'Opening paragraph that must remain completely untouched.',
    '',
    'This policy proves a 47% drop in wait times nationwide. Every major agency adopted the standard by 2024.',
    '',
    'Closing paragraph that also stays untouched.',
  ].join('\n');

  const ctx = buildClaimsSofteningContext({
    deliverableText: deliverable,
    flaggedItems: sampleFlaggedItems,
    contextWindow: 16_000,
  });
  assert.equal(ctx.ok, true);
  if (ctx.ok) {
    const prompt = ctx.messages.map((m) => m.content).join('\n');
    assert.match(prompt, /NEVER invent sources/);
    assert.match(prompt, /47% drop/);
  }

  // Empty flagged list fails cleanly
  assert.equal(
    buildClaimsSofteningContext({
      deliverableText: deliverable,
      flaggedItems: [],
      contextWindow: 16_000,
    }).ok,
    false
  );

  // Validator keeps safe edit, rejects invented URL, unflagged quote, unchanged edit, and runaway expansion
  const parsed = parseAndValidateClaimsSoftening(
    JSON.stringify({
      replacements: [
        {
          quote: 'This policy proves a 47% drop in wait times nationwide.',
          replacement: 'This policy appears associated with lower wait times in some reports.',
        },
        {
          quote: 'Every major agency adopted the standard by 2024.',
          replacement: 'See https://fake-source.example/study for agency adoption rates.',
        },
        {
          quote: 'Opening paragraph that must remain completely untouched.',
          replacement: 'Altered opening paragraph.',
        },
        {
          quote: 'This policy proves a 47% drop in wait times nationwide.',
          replacement: 'This policy proves a 47% drop in wait times nationwide.',
        },
      ],
      summary: 'Softened one overstated claim and skipped unsafe edits.',
    }),
    deliverable,
    sampleFlaggedItems
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.replacements.length, 1);
  assert.ok(parsed.droppedCount >= 2);

  const applied = applyClaimSofteningReplacements(deliverable, parsed.replacements);
  assert.equal(applied.appliedCount, 1);
  assert.ok(applied.text.includes('Opening paragraph that must remain completely untouched.'));
  assert.ok(applied.text.includes('Closing paragraph that also stays untouched.'));
  assert.ok(
    applied.text.includes('This policy appears associated with lower wait times in some reports.')
  );
  assert.ok(applied.text.includes('Every major agency adopted the standard by 2024.'));

  // Markdown-formatted quote + curly quotes + em-dash still match cleanly
  const mdDeliverable = 'Intro.\n\nThis policy **proves** a “47%” drop—everywhere.\n\nOutro.';
  const mdApplied = applyClaimSofteningReplacements(mdDeliverable, [
    {
      quote: 'This policy proves a "47%" drop-everywhere.',
      replacement: 'This policy appears to lower wait times.',
    },
  ]);
  assert.equal(mdApplied.appliedCount, 1);
  assert.equal(mdApplied.text, 'Intro.\n\nThis policy appears to lower wait times.\n\nOutro.');
});

test('softenFlaggedClaims creates a new FinalOutputRecord version and keeps v1 unchanged', async () => {
  const projectId = 'proj-pass3-soften';
  const now = 1_700_000_000_000;
  const v1Text = [
    '# Report',
    '',
    'This intro stays identical.',
    '',
    'This policy proves a 47% drop in wait times nationwide.',
  ].join('\n');

  const model: ModelRecord = {
    id: 'm-soften-1',
    display_name: 'Soften Test Model',
    provider_type: 'openai_compatible',
    base_url: 'https://api.example.com',
    model_id: 'test-model',
    key_last4: '1234',
    has_key: true,
    context_window: 32_000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: now,
    updated_at: now,
  };

  const v1: FinalOutputRecord = {
    id: 'fo-p3-v1',
    project_id: projectId,
    version: 1,
    mode: 'document',
    architecture: v1Text,
    unresolved_tradeoffs: '',
    development_prompt: '',
    created_at: now,
    edited_at: null,
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    source: {
      mode: 'document',
      end_reason: 'early_exit',
      rounds: 3,
      ledger_counts: {
        by_type: { decision: 0, objection: 0, open_issue: 0, proposal: 0 },
        by_status: {},
        total: 0,
      },
      models_used: {},
      unresolved_ids: [],
      token_usage: {
        architecture: { tokens_in: 500, tokens_out: 400 },
        unresolved_tradeoffs: { tokens_in: 100, tokens_out: 50 },
        development_prompt: { tokens_in: 100, tokens_out: 50 },
      },
    },
    claims_audit: {
      status: 'complete',
      source: 'model',
      generated_at: now,
      tokens_in: 120,
      tokens_out: 40,
      items: [sampleFlaggedItems[0]],
      summary: 'One overstated claim flagged.',
    },
  };

  await db.projects.put({
    id: projectId,
    name: 'Pass 3 Soften Test',
    created_at: now,
    updated_at: now,
  });
  await db.models.put(model);
  await db.agents.put({
    id: 'orch-p3',
    project_id: projectId,
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: null,
    secondary_tags: [],
    model_id: model.id,
    position: 0,
    created_at: now,
    updated_at: now,
  });
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify({
      project_id: projectId,
      status: 'ended',
      max_rounds: 5,
      current_round: 3,
      end_reason: 'early_exit',
      started_at: now,
      ended_at: now,
      updated_at: now,
      tokens_in: 100,
      tokens_out: 50,
    }),
    updated_at: now,
  });
  await db.final_outputs.put(v1);

  const result = await softenFlaggedClaims(
    projectId,
    v1.id,
    {},
    {
      now: () => now + 5000,
      callAgentModelDeps: {
        loadModels: async () => [model],
        hasModelKey: () => true,
        invokeModel: async () => ({
          text: JSON.stringify({
            replacements: [
              {
                quote: 'This policy proves a 47% drop in wait times nationwide.',
                replacement: 'Early reports suggest this policy may reduce wait times.',
              },
            ],
            summary: 'Softened the unverified nationwide percentage claim.',
          }),
          usage: { inputTokens: 180, outputTokens: 60, totalTokens: 240 },
          modelId: model.id,
          modelDisplayName: model.display_name,
          latencyMs: 25,
          error: null,
        }),
      },
    }
  );

  assert.equal(result.appliedCount, 1);
  assert.equal(result.record.version, 2);
  assert.equal(result.record.source.softened_from_version, 1);
  assert.equal(result.record.source.softened_claims_count, 1);
  assert.ok(result.record.architecture.includes('This intro stays identical.'));
  assert.ok(
    result.record.architecture.includes('Early reports suggest this policy may reduce wait times.')
  );
  assert.equal(result.record.claims_audit, undefined);

  // Softened version uses PartTokenUsage keys and does NOT double-count v1's untouched parts
  assert.deepEqual(result.record.source.token_usage?.architecture, {
    tokens_in: 180,
    tokens_out: 60,
  });
  assert.deepEqual(result.record.source.token_usage?.unresolved_tradeoffs, {
    tokens_in: 0,
    tokens_out: 0,
  });
  const totals = computeProjectTokenTotals({ finalOutputs: [v1, result.record] });
  assert.equal(totals.finalOutput, 500 + 400 + 100 + 50 + 100 + 50 + 180 + 60);
  assert.equal(totals.partial, false);

  // Original v1 remains byte-for-byte untouched in Dexie
  const storedV1 = await db.final_outputs.get(v1.id);
  assert.equal(storedV1?.architecture, v1Text);
  assert.equal(storedV1?.claims_audit?.items.length, 1);
});
