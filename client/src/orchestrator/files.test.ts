import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyFileKind,
  formatBytes,
  getFileExtension,
  selectRelevantFileExcerpt,
  truncateExtractedText,
} from './fileUtils';

test('getFileExtension handles paths, uppercase, and extensionless names', () => {
  assert.equal(getFileExtension('Brief.PDF'), 'pdf');
  assert.equal(getFileExtension('folder/sub/spec.md'), 'md');
  assert.equal(getFileExtension('README'), '');
  assert.equal(getFileExtension('.gitignore'), '');
});

test('classifyFileKind recognizes supported formats and rejects unsupported ones', () => {
  assert.equal(classifyFileKind('requirements.pdf'), 'pdf');
  assert.equal(classifyFileKind('overview.docx'), 'docx');
  assert.equal(classifyFileKind('config.json'), 'json');
  assert.equal(classifyFileKind('data.csv'), 'csv');
  assert.equal(classifyFileKind('notes.md'), 'markdown');
  assert.equal(classifyFileKind('memo.txt'), 'text');
  assert.equal(classifyFileKind('app.tsx'), 'code');
  assert.equal(classifyFileKind('malware.exe'), null);
  assert.equal(classifyFileKind('archive.zip'), null);
});

test('formatBytes renders human-readable sizes', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.00 MB');
});

test('truncateExtractedText flags truncation accurately', () => {
  const shortRes = truncateExtractedText('hello', 10);
  assert.equal(shortRes.truncated, false);
  assert.equal(shortRes.text, 'hello');

  const longRes = truncateExtractedText('abcdefghij', 5);
  assert.equal(longRes.truncated, true);
  assert.equal(longRes.text, 'abcde');
});

test('selectRelevantFileExcerpt keeps opening context and relevant matching section', () => {
  const text = [
    'Opening project charter explaining the overall system goals and vision.',
    'Unrelated filler section about cafeteria schedules and lunch menus. '.repeat(25),
    'Security architecture notes explaining strict Content-Security-Policy and allowlists. '.repeat(12),
    'Closing appendix with historical dates. '.repeat(25),
  ].join('\n\n');

  const res = selectRelevantFileExcerpt(text, 'security allowlists policy', 1600);
  assert.equal(res.truncated, true);
  assert.match(res.excerpt, /Opening project charter/);
  assert.match(res.excerpt, /Security architecture notes/);
  assert.match(res.excerpt, /omitted due to context limit/);
});
