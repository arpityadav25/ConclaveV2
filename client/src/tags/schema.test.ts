import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseTagImportJson, slugifyTagId, validateTagObject } from './schema.ts';

test('slugifyTagId converts names to valid lowercase slugs', () => {
  assert.equal(slugifyTagId('Fact-Checker'), 'fact-checker');
  assert.equal(slugifyTagId('  API Security Reviewer! '), 'api-security-reviewer');
});

test('validateTagObject rejects invalid schemas with readable errors', () => {
  const bad = validateTagObject({
    id: 'Bad Slug!',
    name: '',
    category: 'Technical',
    mission: 'Test',
    focus_areas: [],
    challenges: ['ok'],
    out_of_scope: ['ok'],
    output_format: 'List',
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.equal(bad.errors.length >= 3, true);
  }
});

test('parseTagImportJson handles single object, array, and invalid JSON', () => {
  const single = JSON.stringify({
    id: 'qa-engineer',
    name: 'QA Engineer',
    category: 'Technical',
    mission: 'Catch regressions before release.',
    focus_areas: ['edge cases'],
    challenges: ['untested assumptions'],
    out_of_scope: ['marketing copy'],
    output_format: 'Checklist',
  });
  const resSingle = parseTagImportJson('qa.json', single);
  assert.equal(resSingle.errors.length, 0);
  assert.equal(resSingle.tags.length, 1);

  const resArray = parseTagImportJson('batch.json', `[${single}]`);
  assert.equal(resArray.errors.length, 0);
  assert.equal(resArray.tags.length, 1);

  const resBad = parseTagImportJson('broken.json', '{not valid json');
  assert.equal(resBad.tags.length, 0);
  assert.equal(resBad.errors.length, 1);
  assert.match(resBad.errors[0], /broken\.json/);
});

test('all 35 bundled tag files in client/seed/tags pass strict schema validation', () => {
  const tagsDir = path.resolve(process.cwd(), 'client/seed/tags');
  const files = fs.readdirSync(tagsDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 35);

  const seenIds = new Set<string>();
  for (const file of files) {
    const raw = fs.readFileSync(path.join(tagsDir, file), 'utf8');
    const parsed = parseTagImportJson(file, raw);
    assert.equal(parsed.errors.length, 0, `${file} had errors: ${parsed.errors.join(', ')}`);
    assert.equal(parsed.tags.length, 1);
    const tag = parsed.tags[0];
    assert.equal(seenIds.has(tag.id), false, `Duplicate tag id: ${tag.id}`);
    seenIds.add(tag.id);

    if (tag.id === 'critic') {
      assert.equal(
        tag.mission,
        'Find the most serious flaws in any proposal before they become expensive.'
      );
      assert.deepEqual(tag.focus_areas, [
        'hidden assumptions',
        'failure modes',
        'missing requirements',
        'scaling and maintenance risks',
      ]);
      assert.deepEqual(tag.challenges, [
        'optimistic estimates',
        'unproven claims',
        'solutions that add complexity without clear benefit',
      ]);
      assert.deepEqual(tag.out_of_scope, [
        'proposing a full alternative design',
        'style or wording preferences',
      ]);
    }
  }
});
