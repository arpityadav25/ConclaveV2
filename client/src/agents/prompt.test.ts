import test from 'node:test';
import assert from 'node:assert/strict';
import type { TagRecord } from '@/db/types';
import { buildSystemPrompt, enforceTagSelection, MAX_SECONDARY_TAGS } from './prompt.ts';

const criticTag: TagRecord = {
  id: 'critic',
  name: 'Critic',
  category: 'Cross-cutting',
  mission: 'Find the most serious flaws in any proposal before they become expensive.',
  focus_areas: ['hidden assumptions', 'failure modes'],
  challenges: ['optimistic estimates'],
  out_of_scope: ['style preferences'],
  output_format: 'Numbered list with severity.',
  is_seeded: true,
  updated_at: 0,
};

const simplifierTag: TagRecord = {
  id: 'simplifier',
  name: 'Simplifier',
  category: 'Cross-cutting',
  mission: 'Remove unnecessary moving parts.',
  focus_areas: ['redundant layers'],
  challenges: ['premature abstraction'],
  out_of_scope: ['cutting safety rules'],
  output_format: 'Short list of cuts.',
  is_seeded: true,
  updated_at: 0,
};

const dbTag: TagRecord = {
  id: 'database-specialist',
  name: 'Database Specialist',
  category: 'Technical',
  mission: 'Protect data integrity.',
  focus_areas: ['indexes'],
  challenges: ['orphan records'],
  out_of_scope: ['UI layout'],
  output_format: 'Schema spec.',
  is_seeded: true,
  updated_at: 0,
};

test('enforceTagSelection blocks a third secondary tag and deduplicates against primary', () => {
  const valid = enforceTagSelection('critic', ['simplifier', 'database-specialist', 'critic']);
  assert.equal(valid.primaryTag, 'critic');
  assert.deepEqual(valid.secondaryTags, ['simplifier', 'database-specialist']);
  assert.equal(MAX_SECONDARY_TAGS, 2);

  assert.throws(() => {
    enforceTagSelection('critic', ['simplifier', 'database-specialist', 'extra-tag']);
  }, /at most 2 secondary tags/i);
});

test('buildSystemPrompt includes primary full, secondary mission/focus, ALL challenges/out_of_scope, and shared rules', () => {
  const tagsMap = new Map<string, TagRecord>([
    [criticTag.id, criticTag],
    [simplifierTag.id, simplifierTag],
    [dbTag.id, dbTag],
  ]);

  const prompt = buildSystemPrompt(
    {
      name: 'Agent 1',
      kind: 'agent',
      primary_tag: 'critic',
      secondary_tags: ['simplifier', 'database-specialist'],
    },
    tagsMap,
    '- Be concise.'
  );

  assert.match(prompt, /Agent 1/);
  assert.match(prompt, /Numbered list with severity\./); // Primary output format included
  assert.doesNotMatch(prompt, /Schema spec\./); // Secondary output format omitted
  assert.match(prompt, /Remove unnecessary moving parts\./); // Secondary mission
  assert.match(prompt, /indexes/); // Secondary focus area
  assert.match(prompt, /optimistic estimates/); // Primary challenge
  assert.match(prompt, /premature abstraction/); // Secondary challenge
  assert.match(prompt, /orphan records/); // Secondary challenge
  assert.match(prompt, /style preferences/); // Primary out_of_scope
  assert.match(prompt, /cutting safety rules/); // Secondary out_of_scope
  assert.match(prompt, /UI layout/); // Secondary out_of_scope
  assert.match(prompt, /- Be concise\./);
});

test('buildSystemPrompt uses orchestrator prompt cleanly for orchestrator kind', () => {
  const prompt = buildSystemPrompt(
    {
      name: 'Lead Orchestrator',
      kind: 'orchestrator',
      primary_tag: 'critic',
      secondary_tags: ['simplifier'],
    },
    new Map([[criticTag.id, criticTag]]),
    '- Ignored agent rules.',
    'Challenge weak outputs and report honestly.'
  );

  assert.match(prompt, /Lead Orchestrator/);
  assert.match(prompt, /Challenge weak outputs and report honestly\./);
  assert.doesNotMatch(prompt, /Find the most serious flaws/);
});
