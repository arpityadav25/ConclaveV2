import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractJsonBlock,
  formatRequirementsForContext,
  validateRequirementsContent,
} from './requirementsLogic';

const VALID_SAMPLE = {
  project_overview: {
    project_name: 'Agent Council',
    objective: 'Help users plan collaborative AI projects safely.',
    problem: 'Ideas and requirements scatter across ad-hoc chats.',
    intended_outcome: 'A clear, user-approved specification ready for Stage 3.',
  },
  functional_requirements: [
    'Persist orchestrator chat messages per project in IndexedDB.',
    'Generate versioned requirement drafts from conversation and files.',
  ],
  non_functional_requirements: [
    { category: 'Security', items: ['Treat uploaded files as untrusted reference text.'] },
    { category: 'Reliability', items: ['Never lose a user message when a model call fails.'] },
  ],
  constraints: ['Browser-local persistence only.'],
  assumptions: ['Users prefer manual approval before moving to council rounds.'],
  open_questions: ['Should PDFs larger than 5 MB keep extracted text in backups?'],
  important_decisions: ['Default chat retention is never auto-delete.'],
};

test('validateRequirementsContent accepts a valid structured payload', () => {
  const res = validateRequirementsContent(VALID_SAMPLE);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.content.project_overview.project_name, 'Agent Council');
    assert.equal(res.content.functional_requirements.length, 2);
    assert.equal(res.content.non_functional_requirements.length, 2);
    assert.equal(res.content.assumptions.length, 1);
  }
});

test('validateRequirementsContent rejects missing overview fields and empty functional requirements', () => {
  const res = validateRequirementsContent({
    project_overview: { project_name: 'Missing fields' },
    functional_requirements: [],
    non_functional_requirements: [],
    constraints: [],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.ok(res.errors.some((e) => e.includes('objective')));
    assert.ok(res.errors.some((e) => e.includes('functional_requirements')));
  }
});

test('validateRequirementsContent rejects malformed non_functional_requirements entries', () => {
  const res = validateRequirementsContent({
    ...VALID_SAMPLE,
    non_functional_requirements: [{ category: '', items: [123] }],
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.ok(res.errors.some((e) => e.includes('non_functional_requirements')));
  }
});

test('extractJsonBlock extracts JSON from markdown fences or prose wrappers', () => {
  const fenced = 'Here is the draft:\n```json\n{"a": 1}\n```\nDone.';
  assert.equal(extractJsonBlock(fenced), '{"a": 1}');

  const raw = 'Sure! {"b": 2} Hope this helps.';
  assert.equal(extractJsonBlock(raw), '{"b": 2}');

  assert.equal(extractJsonBlock('No JSON here at all'), null);
});

test('formatRequirementsForContext labels assumptions as unconfirmed', () => {
  const res = validateRequirementsContent(VALID_SAMPLE);
  assert.equal(res.ok, true);
  if (res.ok) {
    const formatted = formatRequirementsForContext(res.content);
    assert.match(formatted, /Assumptions \(NOT confirmed requirements\)/);
    assert.match(formatted, /Confirmed Decisions:/);
  }
});
