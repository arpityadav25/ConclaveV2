import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type { RequirementsContent } from '@/db/types';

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
  applyBulkAssumptionAction,
  hasFinalOutputContent,
  toggleFinalOutputConfirmed,
} = await import('@/pages/RequirementsPage');

function makeContent(overrides: Partial<RequirementsContent> = {}): RequirementsContent {
  return {
    project_overview: {
      project_name: 'Automation Business',
      objective: 'Research WhatsApp automation for local shops.',
      problem: 'Unclear feasibility.',
      intended_outcome: 'Actionable report.',
    },
    final_output: {
      deliverable: 'Business Research Report',
      format: 'plain text (.txt)',
      structure: '500 to 1000 words',
      confirmed: false,
    },
    functional_requirements: ['Market analysis'],
    non_functional_requirements: [],
    constraints: ['Max budget 5,000 INR'],
    assumptions: ['Small shops use Android phones', 'English/Hindi summary is fine'],
    open_questions: [],
    important_decisions: ['Confirmed by you: Small shops use Android phones'],
    ...overrides,
  };
}

test('hasFinalOutputContent checks deliverable, structure, and format', () => {
  assert.equal(hasFinalOutputContent(makeContent()), true);
  assert.equal(hasFinalOutputContent(makeContent({ final_output: null })), false);
  assert.equal(
    hasFinalOutputContent(
      makeContent({
        final_output: { deliverable: '  ', format: '', structure: '   ', confirmed: false },
      })
    ),
    false
  );
});

test('applyBulkAssumptionAction supports confirm_all (deduped) and delete_all', () => {
  const base = makeContent();
  const confirmed = applyBulkAssumptionAction(base, 'confirm_all');
  assert.deepEqual(confirmed.assumptions, []);
  assert.deepEqual(confirmed.important_decisions, [
    'Confirmed by you: Small shops use Android phones',
    'Confirmed by you: English/Hindi summary is fine',
  ]);

  const cleared = applyBulkAssumptionAction(base, 'delete_all');
  assert.deepEqual(cleared.assumptions, []);
  assert.deepEqual(cleared.important_decisions, base.important_decisions);
});

test('toggleFinalOutputConfirmed updates confirmed flag only when final_output has content', () => {
  const base = makeContent();
  const on = toggleFinalOutputConfirmed(base, true);
  assert.equal(on.final_output?.confirmed, true);

  const off = toggleFinalOutputConfirmed(on, false);
  assert.equal(off.final_output?.confirmed, false);

  const empty = makeContent({ final_output: null });
  assert.equal(toggleFinalOutputConfirmed(empty, true), empty);
});
