import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

if (!globalThis.crypto) {
  const { webcrypto } = await import('node:crypto');
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
}
if (typeof (globalThis as { window?: unknown }).window === 'undefined') {
  Object.defineProperty(globalThis, 'window', {
    value: {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    },
    configurable: true,
  });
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

const { buildRunFixture, validateRunFixture } = await import('../runFixture');
const { replayFixture } = await import('./replayHarness');
import type { ModelRecord } from '../../db/types';
import type { RunFixture } from '../runFixture';

function makeTinyTwoRoundFixture(): RunFixture {
  return {
    fixture_version: 1,
    name: 'Tiny Deterministic Fixture',
    exported_at: '2026-12-21T00:00:00.000Z',
    requirements: {
      version: 1,
      content: {
        project_overview: {
          project_name: 'Tiny Deterministic Fixture',
          objective: 'Verify deterministic 2-round early exit replay.',
          problem: 'Need fast offline harness self-tests.',
          intended_outcome: 'Two rounds conclude cleanly with early_exit.',
        },
        functional_requirements: ['Produce one concise accepted proposal.'],
        non_functional_requirements: [],
        constraints: ['Theory only.'],
        assumptions: [],
        open_questions: [],
        important_decisions: [],
      },
    },
    config: {
      depth: 'quick',
      min_rounds: 2,
      max_rounds: 3,
      token_budget: 0,
      block_on_open_items: false,
      require_cross_review_sign_off: false,
    },
    model_slots: [{ slot: 'model_1', display_name: 'Model 1', context_window: 32000 }],
    agents: [
      {
        id: 'orch-tiny',
        kind: 'orchestrator',
        name: 'Orchestrator',
        position: 0,
        primary_tag: null,
        secondary_tags: [],
        model_slot: 'model_1',
        fallback_model_slots: [],
      },
      {
        id: 'agent-a1',
        kind: 'agent',
        name: 'Architect',
        position: 1,
        primary_tag: 'system-architect',
        secondary_tags: [],
        model_slot: 'model_1',
        fallback_model_slots: [],
      },
      {
        id: 'agent-a2',
        kind: 'agent',
        name: 'Reviewer',
        position: 2,
        primary_tag: 'reviewer',
        secondary_tags: [],
        model_slot: 'model_1',
        fallback_model_slots: [],
      },
    ],
    calls: [
      {
        round: 1,
        step: 'agent_turns',
        agent_id: 'agent-a1',
        agent_name: 'Architect',
        model_slot: 'model_1',
        raw_response: JSON.stringify({
          agreements: [],
          objections: [],
          proposals: [
            {
              text: 'Keep the architecture modular with clear boundaries between storage and domain logic.',
              rationale: 'Improves maintainability and testability.',
              revises: null,
            },
          ],
          position_changes: [],
        }),
      },
      {
        round: 1,
        step: 'agent_turns',
        agent_id: 'agent-a2',
        agent_name: 'Reviewer',
        model_slot: 'model_1',
        raw_response: JSON.stringify({
          agreements: [{ ref: 'P-001', note: 'Clear modular boundaries are helpful.' }],
          objections: [],
          proposals: [],
          position_changes: [],
        }),
      },
      {
        round: 1,
        step: 'orchestrator_update',
        agent_id: 'orch-tiny',
        agent_name: 'Orchestrator',
        model_slot: 'model_1',
        raw_response: JSON.stringify({
          ledger_operations: [
            {
              op: 'create',
              type: 'proposal',
              text: 'Keep the architecture modular with clear boundaries between storage and domain logic.',
              severity: null,
              author: 'agent-a1',
              target: null,
              evidence: null,
              fix: null,
              matches: null,
              note: 'Initial modular boundary proposal.',
            },
          ],
          rolling_summary: 'Round 1 proposed modular boundaries (P-001); Reviewer agreed.',
        }),
      },
      {
        round: 2,
        step: 'agent_turns',
        agent_id: 'agent-a1',
        agent_name: 'Architect',
        model_slot: 'model_1',
        raw_response: JSON.stringify({
          agreements: [{ ref: 'P-001', note: 'Confirmed ready to accept.' }],
          objections: [],
          proposals: [],
          position_changes: [{ ref: 'P-001', change: 'maintained', note: 'Still stands.' }],
        }),
      },
      {
        round: 2,
        step: 'agent_turns',
        agent_id: 'agent-a2',
        agent_name: 'Reviewer',
        model_slot: 'model_1',
        raw_response: JSON.stringify({
          agreements: [{ ref: 'P-001', note: 'Agree to accept P-001.' }],
          objections: [],
          proposals: [],
          position_changes: [],
        }),
      },
      {
        round: 2,
        step: 'orchestrator_update',
        agent_id: 'orch-tiny',
        agent_name: 'Orchestrator',
        model_slot: 'model_1',
        raw_response: JSON.stringify({
          ledger_operations: [
            {
              op: 'update',
              id: 'P-001',
              status: 'accepted',
              note: 'Both agents agreed on P-001.',
            },
          ],
          rolling_summary: 'Round 2 accepted P-001 with unanimous agreement.',
        }),
      },
    ],
  };
}

test('1. tiny 2-round fixture runs to early_exit deterministically across two runs', async () => {
  const fixture = makeTinyTwoRoundFixture();
  const r1 = await replayFixture(fixture, { projectId: 'self-test-det-1' });
  const r2 = await replayFixture(fixture, { projectId: 'self-test-det-2' });

  assert.equal(r1.exhausted, false);
  assert.equal(r2.exhausted, false);
  assert.equal(r1.mismatches.length, 0);
  assert.equal(r2.mismatches.length, 0);
  assert.equal(r1.endReason, 'early_exit');
  assert.equal(r2.endReason, 'early_exit');
  assert.equal(r1.rounds.length, 2);
  assert.equal(r2.rounds.length, 2);
  assert.equal(r1.callCount, 6);
  assert.equal(r2.callCount, 6);

  const statuses1 = Object.fromEntries(r1.ledger.map((i) => [i.id, i.status]));
  const statuses2 = Object.fromEntries(r2.ledger.map((i) => [i.id, i.status]));
  assert.deepEqual(statuses1, statuses2);
  assert.deepEqual(statuses1, { 'P-001': 'accepted' });
});

test('2. missing recording reports exhausted: true cleanly without throwing', async () => {
  const fixture = makeTinyTwoRoundFixture();
  // Drop the last orchestrator update so round 2 exhausts cleanly.
  fixture.calls = fixture.calls.slice(0, -1);

  const result = await replayFixture(fixture, { projectId: 'self-test-exhausted' });
  assert.equal(result.exhausted, true);
  assert.deepEqual(result.at, {
    round: 2,
    step: 'orchestrator_update',
    agent_id: 'orch-tiny',
    agent_name: 'Orchestrator',
  });
  assert.equal(result.endReason, null);
  assert.equal(result.runState.status, 'paused');
});

test('3. out-of-order / unexpected call is reported in mismatches', async () => {
  const fixture = makeTinyTwoRoundFixture();
  // Swap agent-a1 and agent-a2 in Round 1 so the runner hits them out of order.
  const first = fixture.calls[0];
  fixture.calls[0] = fixture.calls[1];
  fixture.calls[1] = first;

  const result = await replayFixture(fixture, { projectId: 'self-test-mismatch' });
  assert.equal(result.endReason, 'early_exit');
  assert.equal(result.mismatches.length, 1, `Expected 1 out-of-order mismatch, got ${result.mismatches.length}`);
  assert.match(result.mismatches[0].message, /Out-of-order call/i);
  assert.equal(result.mismatches[0].expected?.agent_id, 'agent-a2');
  assert.equal(result.mismatches[0].actual.agent_id, 'agent-a1');
});

test('4. buildRunFixture strips secrets/base URLs/real model IDs and validateRunFixture rejects malformed JSON', async () => {
  const fixture = makeTinyTwoRoundFixture();
  const res = await replayFixture(fixture, { projectId: 'self-test-redact' });

  const secretKey = 'sk-super-secret-live-key-99999';
  const secretBaseUrl = 'https://private-proxy.internal.example/v1';
  const realModelId = 'gemini-secret-prod-model-xyz';

  const sensitiveModels: ModelRecord[] = res.models.map((m) => ({
    ...m,
    base_url: secretBaseUrl,
    model_id: realModelId,
    key_last4: '9999',
  }));
  // Pretend an object key carried an api_key field via cast.
  (sensitiveModels[0] as unknown as Record<string, unknown>).api_key = secretKey;

  const exported = buildRunFixture({
    projectName: 'Redaction Check',
    runState: res.runState,
    requirements: res.requirements,
    agents: res.agents,
    rounds: res.rounds,
    messages: res.messages,
    models: sensitiveModels,
    ledger: res.ledger,
    exportedAt: '2026-12-21T00:00:00.000Z',
  });

  const serialized = JSON.stringify(exported);
  assert.equal(serialized.includes(secretKey), false, 'Fixture must not contain API key');
  assert.equal(serialized.includes(secretBaseUrl), false, 'Fixture must not contain base URL');
  assert.equal(serialized.includes(realModelId), false, 'Fixture must not contain real model ID');
  assert.equal(exported.model_slots[0].slot, 'model_1');
  assert.equal(exported.incomplete, undefined);

  // Also check missing raw_response marks incomplete: true with a readable note.
  const incompleteExport = buildRunFixture({
    projectName: 'Incomplete Check',
    runState: res.runState,
    requirements: res.requirements,
    agents: res.agents,
    rounds: res.rounds.map((r) => ({ ...r, raw_response: undefined })),
    messages: [],
    models: sensitiveModels,
    ledger: res.ledger,
  });
  assert.equal(incompleteExport.incomplete, true);
  assert.ok(incompleteExport.incomplete_note && incompleteExport.incomplete_note.length > 0);

  // validateRunFixture rejects malformed JSON and invalid schemas with readable errors.
  const badJson = validateRunFixture('{ not valid json');
  assert.equal(badJson.ok, false);
  if (!badJson.ok) assert.match(badJson.errors[0], /Invalid JSON/i);

  const badVersion = validateRunFixture({ fixture_version: 99 });
  assert.equal(badVersion.ok, false);
  if (!badVersion.ok) assert.ok(badVersion.errors.some((e) => /fixture_version/i.test(e)));
});

test('5. round trip: build fixture from finished run, replay it, confirm end_reason and ledger match', async () => {
  const initialFixture = makeTinyTwoRoundFixture();
  const firstRun = await replayFixture(initialFixture, { projectId: 'self-test-rt-1' });

  const built = buildRunFixture({
    projectName: 'Round Trip Fixture',
    runState: firstRun.runState,
    requirements: firstRun.requirements,
    agents: firstRun.agents,
    rounds: firstRun.rounds,
    messages: firstRun.messages,
    models: firstRun.models,
    ledger: firstRun.ledger,
    exportedAt: '2026-12-21T00:00:00.000Z',
  });

  const validated = validateRunFixture(JSON.stringify(built));
  assert.equal(validated.ok, true, validated.ok ? '' : validated.errors.join('; '));
  if (!validated.ok) return;

  const secondRun = await replayFixture(validated.fixture, { projectId: 'self-test-rt-2' });
  assert.equal(secondRun.exhausted, false);
  assert.equal(secondRun.mismatches.length, 0);
  assert.equal(secondRun.endReason, firstRun.endReason);
  assert.equal(secondRun.endReason, built.expected?.end_reason);

  const firstStatuses = Object.fromEntries(firstRun.ledger.map((i) => [i.id, i.status]));
  const secondStatuses = Object.fromEntries(secondRun.ledger.map((i) => [i.id, i.status]));
  assert.deepEqual(secondStatuses, firstStatuses);
  assert.deepEqual(secondStatuses, built.expected?.ledger_statuses);
});
