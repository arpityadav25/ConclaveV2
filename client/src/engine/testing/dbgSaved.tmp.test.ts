import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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

const { replayFixture } = await import('./replayHarness');
const { validateRunFixture } = await import('../runFixture');
const { computeFinalOutputAutoChecks, summarizeRequirementTrace } = await import(
  '../deliverableChecks'
);
const { listCoverageRequirementParts, listRequirementParts } = await import('../focusedPass');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(__dirname, '../../../../public/assets/aistudio');

function loadFixture(filename: string) {
  const raw = fs.readFileSync(path.join(ASSETS_DIR, filename), 'utf8');
  const parsed = validateRunFixture(raw);
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.errors.join('; '));
  if (!parsed.ok) throw new Error('Invalid fixture');
  return parsed.fixture;
}

function loadDeliverable(filename: string): string {
  return fs.readFileSync(path.join(ASSETS_DIR, filename), 'utf8');
}

function extractRejectedOps(
  messages: Awaited<ReturnType<typeof replayFixture>>['messages']
): string[] {
  const rejected: string[] = [];
  for (const m of messages) {
    if (m.event_kind !== 'round_summary') continue;
    for (const line of m.content.split('\n')) {
      if (/rejected\s*:/i.test(line) || /update rejected/i.test(line) || /skipped.*unknown/i.test(line)) {
        rejected.push(`R${m.round ?? '?'}: ${line.trim()}`);
      }
    }
  }
  return rejected;
}

function getRunTokens(runState: Awaited<ReturnType<typeof replayFixture>>['runState']) {
  const tokensIn = runState.tokens_in ?? 0;
  const tokensOut = runState.tokens_out ?? 0;
  const tokensThinking = runState.tokens_thinking ?? 0;
  return { tokensIn, tokensOut, tokensThinking, total: tokensIn + tokensOut + tokensThinking };
}

function adaptCoverageCheckCall<T extends ReturnType<typeof loadFixture>>(
  fixture: T,
  partIdMap: Record<string, string>
): T {
  const clone: T = JSON.parse(JSON.stringify(fixture));
  for (const call of clone.calls) {
    if (call.round === 4 && call.step === 'focused_turns') {
      const payload = JSON.parse(call.raw_response) as {
        coverage_check?: Array<{ part_id: string; [k: string]: unknown }>;
      };
      if (Array.isArray(payload.coverage_check)) {
        payload.coverage_check = payload.coverage_check
          .filter((entry) => entry.part_id in partIdMap)
          .map((entry) => ({ ...entry, part_id: partIdMap[entry.part_id] }));
        call.raw_response = JSON.stringify(payload, null, 2);
      }
    }
  }
  return clone;
}

function dropCrossReviewCalls<T extends ReturnType<typeof loadFixture>>(
  fixture: T,
  rounds: readonly number[]
): T {
  const clone: T = JSON.parse(JSON.stringify(fixture));
  clone.calls = clone.calls.filter(
    (call) => !(rounds.includes(call.round ?? -1) && call.step === 'cross_review')
  );
  return clone;
}

test('listCoverageRequirementParts removes style/format, length-target, and near-duplicate subset parts with deduped listRequirementParts', () => {
  const yt = loadFixture('youtube-script_run-fixture_2026-12-23_b88c1ba7.json');
  assert.equal(listRequirementParts(yt.requirements.content).length, 6);
  const ytCov = listCoverageRequirementParts(yt.requirements.content);
  assert.equal(ytCov.length, 3);
  assert.ok(ytCov.every((p) => !/voiceover-only script$|documentary tone|objective tone/i.test(p)));
  assert.ok(ytCov[1].includes('10-minute voiceover-only script'));

  const wt = loadFixture('War-tactics_run-fixture_2026-12-23_1__78e06105.json');
  assert.equal(listRequirementParts(wt.requirements.content).length, 6);
  const wtCov = listCoverageRequirementParts(wt.requirements.content);
  assert.equal(wtCov.length, 4);
  // Subset R4 collapsed into R1 (keeping first)
  assert.ok(wtCov[0].includes('modern operational tactics and overall strategy'));
  assert.ok(!wtCov.some((p) => p === 'Research and analyze modern operational tactics used by the Indian Navy.'));
  // Length-target parts excluded from coverage list
  assert.ok(wtCov.every((p) => !/1,500-word|approximately 1,500 words/i.test(p)));
  // Subset R8 ("Rely on open-source defense research.") collapsed into R5
  assert.ok(wtCov.some((p) => p.includes('credible open-source defense research and public domain')));
  assert.ok(!wtCov.some((p) => p === 'Rely on open-source defense research.'));
});

test('saved youtube-script fixture rejects legacy 7-part coverage checklist at R4 and replays full 5 rounds cleanly when mapped to 3-part checklist', async () => {
  const rawFixture = loadFixture('youtube-script_run-fixture_2026-12-23_b88c1ba7.json');
  const deliverable = loadDeliverable('youtube-script_final-deliverable_2026-12-23_1__508b8537.txt');

  // Raw legacy fixture: R1-R3 match identically; R4 rejects old R1..R7 coverage_check against new R1..R3 checklist.
  const rawResult = await replayFixture(rawFixture, {
    projectId: 'replay-saved-yt-raw',
  });
  assert.equal(rawResult.exhausted, true);
  assert.equal(rawResult.rounds.length, 4);
  assert.equal(rawResult.mismatches.length, 1);
  assert.equal(rawResult.ledger.find((i) => i.id === 'O-001')?.status, 'resolved');
  assert.equal(rawResult.ledger.find((i) => i.id === 'P-001')?.status, 'rejected');
  assert.equal(rawResult.ledger.find((i) => i.id === 'P-002')?.status, 'accepted');
  assert.equal(rawResult.ledger.find((i) => i.id === 'P-003')?.status, 'accepted');

  // Adapted to the new 3-part coverage checklist (R2+R4 merged to R2; style/format R3, R6, R7 dropped)
  // and without R5's housekeeping cross-review calls (now skipped automatically): full 5-round replay passes.
  const adapted = adaptCoverageCheckCall(rawFixture, {
    R1: 'R1',
    R4: 'R2',
    R5: 'R3',
  });
  const result = await replayFixture(adapted, {
    projectId: 'replay-saved-yt-adapted',
  });

  const tokens = getRunTokens(result.runState);
  const rejectedOps = extractRejectedOps(result.messages);

  // In v14+, R4 creates ONE system-authored consolidated gap proposal (P-004) instead of per-part
  // specialist-authored proposals (P-004..P-006). R5's legacy specialist withdrawal on P-004 is
  // rejected under the author-only rule, keeping P-004 open until max_rounds (cap_reached).
  assert.equal(result.rounds.length, 5);
  assert.equal(result.exhausted, false);
  assert.equal(result.endReason, 'cap_reached');
  assert.equal(result.rounds.find((r) => r.number === 5)?.cross_review_skipped_reason, undefined);
  assert.equal(result.rounds.find((r) => r.number === 3)?.cross_review_skipped_reason, undefined);
  assert.ok(tokens.total > 0 && tokens.total <= 155_000, `Unexpected token total: ${tokens.total}`);
  assert.ok(rejectedOps.some((msg) => /not withdrawn by its author/i.test(msg)));
  const p4 = result.ledger.find((i) => i.id === 'P-004');
  assert.equal(p4?.author_agent, 'orchestrator');
  assert.equal(p4?.status, 'open');
  assert.match(p4?.text ?? '', /^Plan coverage gaps: the accepted plan does not yet explicitly address:/);
  assert.equal(result.ledger.find((i) => i.id === 'P-005'), undefined);
  assert.equal(result.ledger.find((i) => i.id === 'P-006'), undefined);

  const autoChecks = computeFinalOutputAutoChecks(
    {
      architecture: deliverable,
      source: {
        mode: 'document',
        end_reason: result.endReason ?? 'early_exit',
        rounds: result.rounds.length,
        ledger_counts: {
          by_type: { decision: 0, objection: 0, open_issue: 0, proposal: 0 },
          by_status: {},
          total: result.ledger.length,
        },
        models_used: {},
        unresolved_ids: [],
      },
    },
    rawFixture.requirements.content,
    0,
    { ledger: result.ledger, rounds: result.rounds }
  );
  const trace = summarizeRequirementTrace(autoChecks.parts);
  assert.equal(autoChecks.length.status, 'short');
  assert.equal(autoChecks.length.source_label, 'ledger P-003');
  assert.equal(autoChecks.ids.remaining, 0);
  assert.equal(trace.found, 2);
  assert.equal(trace.checked, 3);
  assert.deepEqual(trace.styleItems.map((p) => p.part_id), ['R3', 'R5', 'R6']);
});

test('saved War-tactics fixture rejects legacy 8-part coverage checklist at R4 and replays cleanly when mapped to 4-part checklist', async () => {
  const rawFixture = loadFixture('War-tactics_run-fixture_2026-12-23_1__78e06105.json');
  const deliverable = loadDeliverable('War-tactics_final-deliverable_2026-12-23_1__d50d690c.txt');

  // Batch 6J Part 0: R3 skips redundant housekeeping cross-review (2 out-of-order legacy R3 cross_review
  // mismatches) and now blocks early_exit instead of jumping into the legacy R4 coverage call.
  const rawResult = await replayFixture(rawFixture, {
    projectId: 'replay-saved-wt-raw',
  });
  assert.equal(rawResult.exhausted, true);
  assert.equal(rawResult.rounds.length, 4);
  assert.equal(rawResult.mismatches.length, 2);
  assert.ok(rawResult.rounds.find((r) => r.number === 3)?.cross_review_skipped_reason);
  assert.equal(rawResult.ledger.find((i) => i.id === 'O-001')?.status, 'withdrawn');
  assert.equal(rawResult.ledger.find((i) => i.id === 'P-001')?.status, 'accepted');
  assert.equal(rawResult.ledger.find((i) => i.id === 'P-004')?.status, 'accepted');

  // Adapted to the new 4-part coverage checklist (dropping subset R4, subset R8, and length-target R2 & R7)
  // and without R3/R5 housekeeping cross-review calls (both now skipped automatically):
  const adapted = dropCrossReviewCalls(
    adaptCoverageCheckCall(rawFixture, {
      R1: 'R1',
      R3: 'R2',
      R5: 'R3',
      R6: 'R4',
    }),
    [3, 5]
  );
  const result = await replayFixture(adapted, {
    projectId: 'replay-saved-wt-adapted',
  });

  const tokens = getRunTokens(result.runState);
  const rejectedOps = extractRejectedOps(result.messages);

  // In v14, R4 creates one system-authored consolidated gap proposal (P-005) for any
  // downgraded/partial substantive entries. Legacy R5 has no matching specialist withdrawal
  // and keeps the run from exiting silently with an open gap proposal.
  assert.equal(result.exhausted, true);
  assert.equal(result.endReason, null);
  assert.ok(result.rounds.find((r) => r.number === 3)?.cross_review_skipped_reason);
  assert.ok(tokens.total > 0 && tokens.total <= 95_000, `Unexpected token total: ${tokens.total}`);
  assert.equal(result.ledger.find((i) => i.id === 'O-001')?.status, 'withdrawn');
  for (const id of ['P-001', 'P-002', 'P-003', 'P-004']) {
    assert.equal(result.ledger.find((i) => i.id === id)?.status, 'accepted');
  }
  const p5 = result.ledger.find((i) => i.id === 'P-005');
  console.log('LEDGER:', JSON.stringify(result.ledger.map(i => ({ id: i.id, type: i.type, status: i.status, author: i.author_agent, text: i.text.slice(0, 80) })), null, 2)); console.log('ROUNDS:', JSON.stringify(result.rounds.map(r => ({ n: r.number, kind: r.kind, lens: r.lens, skip: r.cross_review_skipped_reason, step: r.step, status: r.status, cov: r.agent_outputs.map(o => ({ valid: o.status, err: o.validation_error, nf: o.output?.no_findings, warn: o.output?.warnings, entries: o.output?.coverage_check?.map(e => ({ p: e.part_id, s: e.status })) })) })), null, 2)); assert.equal(p5?.author_agent, 'orchestrator');
  assert.equal(p5?.status, 'open');
  assert.match(p5?.text ?? '', /^Plan coverage gaps: the accepted plan does not yet explicitly address:/);

  const autoChecks = computeFinalOutputAutoChecks(
    {
      architecture: deliverable,
      source: {
        mode: 'document',
        end_reason: result.endReason ?? 'early_exit',
        rounds: result.rounds.length,
        ledger_counts: {
          by_type: { decision: 0, objection: 0, open_issue: 0, proposal: 0 },
          by_status: {},
          total: result.ledger.length,
        },
        models_used: {},
        unresolved_ids: [],
      },
    },
    rawFixture.requirements.content,
    0,
    { ledger: result.ledger, rounds: result.rounds }
  );
  assert.equal(autoChecks.length.status, 'ok');
  assert.equal(autoChecks.ids.remaining, 0);
});
