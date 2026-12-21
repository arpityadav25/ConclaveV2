import test from 'node:test';
import assert from 'node:assert/strict';
import type { LedgerItemRecord } from '../db/types';
import {
  clampRollingSummary,
  countWords,
  isEmptyAgentTurn,
  parseAndValidateAgentTurn,
  parseAndValidateOrchestratorUpdate,
  renderAgentTurnTranscript,
} from './validation';

test('parseAndValidateAgentTurn accepts valid 4-key payload', () => {
  const raw = JSON.stringify({
    agreements: [{ ref: 'P-001', note: 'Clear scope' }],
    objections: [
      {
        target: 'P-002',
        text: 'No rollback strategy.',
        severity: 'high',
        evidence: 'Migration drops old table immediately.',
        fix: 'Keep dual-write window before cleanup.',
        repeats: null,
      },
    ],
    proposals: [{ text: 'Add phase-gate checklist.', rationale: 'Reduces drift', revises: null }],
    position_changes: [{ ref: 'O-001', change: 'revised', note: 'Narrowed objection.' }],
  });

  const res = parseAndValidateAgentTurn(raw);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.output.objections.length, 1);
    assert.equal(res.output.objections[0].severity, 'high');
    assert.equal(res.output.agreements[0].ref, 'P-001');
  }
});

test('parseAndValidateAgentTurn rejects missing required top-level keys', () => {
  const raw = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [],
  });
  const res = parseAndValidateAgentTurn(raw);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.ok(res.errors.some((e) => e.includes('position_changes')));
  }
});

test('parseAndValidateAgentTurn rejects objection missing evidence or fix', () => {
  const missingEvidence = JSON.stringify({
    agreements: [],
    objections: [
      { target: 'P-001', text: 'Weak design', severity: 'medium', evidence: '', fix: 'Split modules' },
    ],
    proposals: [],
    position_changes: [],
  });
  const r1 = parseAndValidateAgentTurn(missingEvidence);
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.ok(r1.errors.some((e) => e.includes('evidence')));

  const missingFix = JSON.stringify({
    agreements: [],
    objections: [
      { target: 'P-001', text: 'Weak design', severity: 'medium', evidence: 'Single 2k file', fix: '   ' },
    ],
    proposals: [],
    position_changes: [],
  });
  const r2 = parseAndValidateAgentTurn(missingFix);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.ok(r2.errors.some((e) => e.includes('fix')));
});

test('parseAndValidateAgentTurn rejects invalid severity values', () => {
  const raw = JSON.stringify({
    agreements: [],
    objections: [
      { target: 'P-001', text: 'Issue', severity: 'blocker', evidence: 'Proof', fix: 'Change' },
    ],
    proposals: [],
    position_changes: [],
  });
  const res = parseAndValidateAgentTurn(raw);
  assert.equal(res.ok, false);
  if (!res.ok) assert.ok(res.errors.some((e) => e.includes('severity')));
});

test('parseAndValidateOrchestratorUpdate validates status transitions and clamps rolling summary to 300 words', () => {
  const existing: LedgerItemRecord[] = [
    {
      id: 'P-001',
      project_id: 'proj-1',
      type: 'proposal',
      text: 'Initial proposal',
      author_agent: 'agent-1',
      author_name: 'Architect',
      round: 1,
      severity: null,
      status: 'open',
      created_at: 1000,
      updated_round: 1,
    },
  ];

  const badStatus = JSON.stringify({
    ledger_operations: [{ op: 'update', id: 'P-001', status: 'resolved' }],
    rolling_summary: 'Short summary',
  });
  const badRes = parseAndValidateOrchestratorUpdate(badStatus, existing);
  assert.equal(badRes.ok, false);

  const longSummary = Array.from({ length: 340 }, (_, i) => `word${i}`).join(' ');
  const good = JSON.stringify({
    ledger_operations: [{ op: 'update', id: 'P-001', status: 'revised', text: 'Revised proposal' }],
    rolling_summary: longSummary,
  });
  const goodRes = parseAndValidateOrchestratorUpdate(good, existing);
  assert.equal(goodRes.ok, true);
  if (goodRes.ok) {
    assert.equal(goodRes.summaryTrimmed, true);
    assert.ok(countWords(goodRes.rollingSummary) <= 300);
  }
});

test('clampRollingSummary keeps text under 300 words unchanged', () => {
  const text = 'Clear agreed direction with two open proposals.';
  assert.equal(clampRollingSummary(text, 300), text);
});

test('parseAndValidateOrchestratorUpdate rejects missing or invalid severity for objections and open_issues', () => {
  const missingObjSev = JSON.stringify({
    ledger_operations: [
      { op: 'create', type: 'objection', text: 'No severity given', author: 'a1' },
    ],
    rolling_summary: 'Summary text',
  });
  const r1 = parseAndValidateOrchestratorUpdate(missingObjSev, []);
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.ok(r1.errors.some((e) => e.includes('severity')));

  const invalidIssueSev = JSON.stringify({
    ledger_operations: [
      { op: 'create', type: 'open_issue', text: 'Bad severity', severity: 'urgent', author: 'a1' },
    ],
    rolling_summary: 'Summary text',
  });
  const r2 = parseAndValidateOrchestratorUpdate(invalidIssueSev, []);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.ok(r2.errors.some((e) => e.includes('severity')));

  const proposalNoSev = JSON.stringify({
    ledger_operations: [
      { op: 'create', type: 'proposal', text: 'Proposals need no severity', author: 'a1' },
    ],
    rolling_summary: 'Summary text',
  });
  const r3 = parseAndValidateOrchestratorUpdate(proposalNoSev, []);
  assert.equal(r3.ok, true);
});

test('parseAndValidateAgentTurn accepts valid sign_off only in cross-review and defaults to null elsewhere', () => {
  const payload = JSON.stringify({
    agreements: [{ ref: 'P-001', note: 'Agreed' }],
    objections: [],
    proposals: [],
    position_changes: [],
    sign_off: { verdict: 'approve', note: 'Ready to finalize.' },
  });

  // Normal turn (default): sign_off ignored / defaulted to null
  const normal = parseAndValidateAgentTurn(payload);
  assert.equal(normal.ok, true);
  if (normal.ok) {
    assert.equal(normal.output.sign_off, null);
  }

  // Cross-review turn: sign_off accepted and preserved
  const cross = parseAndValidateAgentTurn(payload, { allowSignOff: true });
  assert.equal(cross.ok, true);
  if (cross.ok) {
    assert.deepEqual(cross.output.sign_off, {
      verdict: 'approve',
      note: 'Ready to finalize.',
    });
    assert.match(renderAgentTurnTranscript(cross.output), /Sign-off: Approve — Ready to finalize\./);
  }

  // Omitted sign_off in cross-review still satisfies the 4-key contract
  const noSignOff = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [],
  });
  const crossOmitted = parseAndValidateAgentTurn(noSignOff, { allowSignOff: true });
  assert.equal(crossOmitted.ok, true);
  if (crossOmitted.ok) {
    assert.equal(crossOmitted.output.sign_off, null);
    assert.doesNotMatch(renderAgentTurnTranscript(crossOmitted.output), /Sign-off:/);
  }
});

test('parseAndValidateAgentTurn rejects invalid sign_off values in cross-review turns', () => {
  const badVerdict = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [],
    sign_off: { verdict: 'maybe', note: 'Unsure' },
  });
  const r1 = parseAndValidateAgentTurn(badVerdict, { allowSignOff: true });
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.ok(r1.errors.some((e) => e.includes('sign_off.verdict')));

  const badShape = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [],
    sign_off: 'approve',
  });
  const r2 = parseAndValidateAgentTurn(badShape, { allowSignOff: true });
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.ok(r2.errors.some((e) => e.includes('sign_off')));

  const badNote = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [],
    sign_off: { verdict: 'object', note: 123 },
  });
  const r3 = parseAndValidateAgentTurn(badNote, { allowSignOff: true });
  assert.equal(r3.ok, false);
  if (!r3.ok) assert.ok(r3.errors.some((e) => e.includes('sign_off.note')));
});

test('isEmptyAgentTurn detects all-empty turns while leaving parseAndValidateAgentTurn schema unchanged', () => {
  const emptyRaw = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [],
  });
  const parsed = parseAndValidateAgentTurn(emptyRaw);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(isEmptyAgentTurn(parsed.output), true);
  }

  assert.equal(
    isEmptyAgentTurn({
      agreements: [{ ref: 'P-001', note: 'Agree' }],
      objections: [],
      proposals: [],
      position_changes: [],
      sign_off: null,
    }),
    false
  );
  assert.equal(
    isEmptyAgentTurn({
      agreements: [],
      objections: [],
      proposals: [{ text: 'Add checklist', rationale: 'Helps prep', revises: null }],
      position_changes: [],
      sign_off: null,
    }),
    false
  );
  assert.equal(
    isEmptyAgentTurn({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'O-001', change: 'maintained', note: 'Still valid' }],
      sign_off: null,
    }),
    false
  );
  assert.equal(
    isEmptyAgentTurn({
      agreements: [],
      objections: [
        {
          target: 'P-001',
          text: 'Missing cost estimate',
          severity: 'medium',
          evidence: 'No budget breakdown',
          fix: 'Add estimate',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
      sign_off: null,
    }),
    false
  );
});

