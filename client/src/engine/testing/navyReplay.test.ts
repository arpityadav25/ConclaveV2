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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NAVY_FIXTURE_PATH = path.join(__dirname, 'fixtures', 'navy-run-old-engine.json');

test('Navy old-engine regression fixture replays through new engine rules end to end', async () => {
  const rawJson = fs.readFileSync(NAVY_FIXTURE_PATH, 'utf8');
  const parsed = validateRunFixture(rawJson);
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.errors.join('; '));
  if (!parsed.ok) return;

  assert.equal(parsed.fixture.reconstructed, true);

  const result = await replayFixture(parsed.fixture, {
    projectId: 'replay-navy-old-engine',
  });

  // Zero out-of-order / unexpected calls during Rounds 1-3 before exhaustion at Round 4.
  assert.equal(
    result.mismatches.length,
    0,
    `Unexpected call mismatches: ${JSON.stringify(result.mismatches, null, 2)}`
  );

  // 1. P-004 is NOT created as a new item; P-002 carries a duplicate-suppressed merged_raise note.
  const p004 = result.ledger.find((item) => item.id === 'P-004');
  assert.equal(p004, undefined, 'Expected near-duplicate P-004 to be suppressed and not created');

  const p002 = result.ledger.find((item) => item.id === 'P-002');
  assert.ok(p002, 'Expected P-002 to exist in the ledger');
  const dupNote = (p002.history ?? []).find(
    (h) => h.action === 'merged_raise' && /duplicate suppressed/i.test(h.note)
  );
  assert.ok(
    dupNote,
    `Expected P-002 to carry a duplicate-suppressed merged_raise note, got: ${JSON.stringify(p002.history)}`
  );

  // 2. P-001 is not silently left "revised" with early_exit after Round 3.
  const p001 = result.ledger.find((item) => item.id === 'P-001');
  assert.ok(p001, 'Expected P-001 to exist in the ledger');
  assert.equal(p001.status, 'revised');
  assert.notEqual(
    result.endReason,
    'early_exit',
    'Expected run NOT to end with early_exit while P-001 is revised and O-001 is open'
  );
  assert.equal(result.exhausted, true, 'Expected replay to exhaust at Round 4 while run continues');
  assert.equal(result.at?.round, 4, `Expected exhaustion at round 4, got ${JSON.stringify(result.at)}`);

  const round3 = result.rounds.find((r) => r.number === 3);
  assert.ok(round3, 'Expected Round 3 record to exist');
  assert.ok(
    round3.exit_blocked_reason && /proposal/i.test(round3.exit_blocked_reason),
    `Expected Round 3 exit_blocked_reason to mention open proposal awaiting disposition, got: ${JSON.stringify(round3.exit_blocked_reason)}`
  );

  // 3. O-001 cannot be closed by the Orchestrator while Fact-checker's latest stance is "maintained".
  const o001 = result.ledger.find((item) => item.id === 'O-001');
  assert.ok(o001, 'Expected O-001 to exist in the ledger');
  assert.notEqual(
    o001.status,
    'resolved',
    'Expected O-001 NOT to be resolved while author stance is maintained'
  );
  assert.equal(o001.status, 'open');

  // 4. No deadlock end reason occurs.
  assert.notEqual(result.endReason, 'deadlock');
});
