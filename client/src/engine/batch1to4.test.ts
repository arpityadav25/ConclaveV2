import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRecord, RoundRecord, TagRecord } from '@/db/types';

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
        source: url.endsWith('.md?raw') ? 'export default "Test prompt";' : '',
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  isNoFindingsFocusedSummary,
  selectLatestSubstantiveSummaryRound,
  getTrailingNoFindingsFocusedRounds,
} = await import('./focusedPass');
const { formatSummaryPlainText } = await import('@/utils/textExportFormatters');
const { RollingSummaryTab } = await import('@/pages/collaboration/RollingSummaryTab');
const { AgentsPage } = await import('@/pages/AgentsPage');

function makeRound(
  number: number,
  summary: string,
  opts: Partial<RoundRecord> = {}
): RoundRecord {
  return {
    id: `r-${number}`,
    project_id: 'proj-b14',
    number,
    status: 'complete',
    step: 'complete',
    max_rounds: 12,
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [],
    cross_review_outputs: [],
    summary,
    outcome: 'early_exit',
    end_reason: 'early_exit',
    new_objection_severities: [],
    started_at: number * 1000,
    completed_at: number * 1000 + 500,
    ...opts,
  };
}

test('#1: selectLatestSubstantiveSummaryRound skips no-findings focused passes and keeps trailing notes', () => {
  const r9 = makeRound(9, 'Overall plan aligns on phased WhatsApp pilot with 5,000 INR cap.', {
    outcome: null,
    end_reason: null,
  });
  const r12 = makeRound(12, 'Focused pass: Consistency (beyond round cap): nothing new', {
    kind: 'focused',
    lens: 'consistency',
    beyond_round_cap: true,
  });
  const rounds = [r9, r12];

  assert.equal(isNoFindingsFocusedSummary(r12.summary), true);
  assert.equal(isNoFindingsFocusedSummary('Focused pass (coverage): nothing new'), true);
  assert.equal(isNoFindingsFocusedSummary(r9.summary), false);

  const latest = selectLatestSubstantiveSummaryRound(rounds);
  assert.equal(latest?.number, 9);

  const trailing = getTrailingNoFindingsFocusedRounds(rounds, latest);
  assert.deepEqual(
    trailing.map((r) => r.number),
    [12]
  );

  const txt = formatSummaryPlainText('Automation Business', rounds, '2026-12-26');
  assert.match(txt, /Latest Summary \(Round 9\)/i);
  assert.ok(txt.includes('phased WhatsApp pilot'));
  assert.ok(txt.includes('After Round 12: Focused pass: Consistency (beyond round cap): nothing new'));

  const html = renderToStaticMarkup(
    React.createElement(RollingSummaryTab, {
      projectName: 'Automation Business',
      latestSummaryRound: latest,
      rounds,
    })
  );
  assert.ok(html.includes('Written after Round 9'));
  assert.ok(html.includes('phased WhatsApp pilot'));
  assert.ok(html.includes('After Round 12: Focused pass: Consistency (beyond round cap): nothing new'));
});

test('#1: falls back to no-findings focused-pass summary when no substantive summary exists yet', () => {
  const r1 = makeRound(1, 'Focused pass (coverage): nothing new', {
    kind: 'focused',
    lens: 'coverage',
  });
  assert.equal(selectLatestSubstantiveSummaryRound([r1])?.number, 1);
});

test('#3: AgentsPage renders Collapse all and per-agent collapse toggles', () => {
  const tags: TagRecord[] = [
    {
      id: 'market-analyst',
      name: 'Market Analyst',
      category: 'Business',
      mission: 'Analyze market.',
      focus_areas: [],
      challenges: [],
      out_of_scope: [],
      output_format: '',
      is_seeded: true,
      updated_at: 1,
    },
  ];
  const agents: AgentRecord[] = [
    {
      id: 'orch-1',
      project_id: 'proj-b14',
      kind: 'orchestrator',
      name: 'Orchestrator',
      primary_tag: null,
      secondary_tags: [],
      model_id: null,
      position: 0,
      created_at: 1,
      updated_at: 1,
    },
    {
      id: 'a-1',
      project_id: 'proj-b14',
      kind: 'agent',
      name: 'Analyst',
      primary_tag: 'market-analyst',
      secondary_tags: [],
      model_id: null,
      position: 1,
      created_at: 1,
      updated_at: 1,
    },
    {
      id: 'a-2',
      project_id: 'proj-b14',
      kind: 'agent',
      name: 'Skeptic',
      primary_tag: null,
      secondary_tags: [],
      model_id: null,
      position: 2,
      created_at: 1,
      updated_at: 1,
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(AgentsPage, {
      project: {
        id: 'proj-b14',
        name: 'Test Project',
        created_at: 1,
        updated_at: 1,
      },
      agents,
      models: [],
      tags,
      teamPresets: [],
      collabTestMode: false,
      agentRules: '',
      orchestratorPrompt: '',
      onRefresh: async () => {},
      onCreateFirstProject: async () => {},
    })
  );
  assert.ok(html.includes('Collapse all'));
  assert.ok(html.includes('aria-expanded="true"'));
});

test('#4: all 10 bundled team presets have valid unique IDs and reference only existing bundled tags', () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const tagsDir = path.resolve(__dirname, '../../seed/tags');
  const presetsDir = path.resolve(__dirname, '../../seed/presets');

  const tagIds = new Set<string>();
  for (const file of fs.readdirSync(tagsDir).filter((f) => f.endsWith('.json'))) {
    const raw = JSON.parse(fs.readFileSync(path.join(tagsDir, file), 'utf8')) as { id: string };
    assert.ok(raw.id);
    tagIds.add(raw.id);
  }

  const presetFiles = fs.readdirSync(presetsDir).filter((f) => f.endsWith('.json'));
  assert.equal(presetFiles.length, 10);

  const seenPresetIds = new Set<string>();
  for (const file of presetFiles) {
    const preset = JSON.parse(fs.readFileSync(path.join(presetsDir, file), 'utf8')) as {
      id: string;
      name: string;
      description: string;
      agents: Array<{ name: string; primary_tag: string; secondary_tags: string[] }>;
    };
    assert.ok(preset.id && !seenPresetIds.has(preset.id), `Duplicate or missing preset id in ${file}`);
    seenPresetIds.add(preset.id);
    assert.ok(preset.name.trim().length > 0);
    assert.ok(preset.description.trim().length > 0);
    assert.ok(preset.agents.length >= 2);
    for (const agent of preset.agents) {
      assert.ok(agent.name.trim().length > 0);
      assert.ok(
        tagIds.has(agent.primary_tag),
        `Preset ${file} references unknown primary_tag "${agent.primary_tag}"`
      );
      assert.ok(agent.secondary_tags.length <= 2);
      for (const sec of agent.secondary_tags) {
        assert.ok(
          tagIds.has(sec),
          `Preset ${file} references unknown secondary_tag "${sec}"`
        );
      }
    }
  }
});
