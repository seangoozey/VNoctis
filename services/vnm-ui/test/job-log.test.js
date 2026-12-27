import test from 'node:test';
import assert from 'node:assert/strict';
import { appendLogChunk, groupLogLines } from '../src/utils/jobLog.js';

test('groupLogLines collapses long web-zip progress runs into one group and preserves line numbers', () => {
  const lines = [
    '[vnm-builder] Building web distribution…',
    ...Array.from({ length: 8592 }, (_, i) => `Writing the web zip package. - ${i + 1} of 8592`),
    '[vnm-builder] Build finished ✅',
  ];
  const items = groupLogLines(lines.map((line, i) => ({ line, num: i + 1 })));
  assert.equal(items.length, 3);
  assert.deepEqual([items[0].type, items[0].num], ['line', 1]);
  assert.equal(items[1].type, 'group');
  assert.equal(items[1].count, 8592);
  assert.equal(items[1].firstNum, 2);
  assert.equal(items[1].lastNum, 8593);
  assert.equal(items[1].firstProgress, 1);
  assert.equal(items[1].lastProgress, 8592);
  assert.equal(items[1].total, 8592);
  assert.equal(items[1].label, 'Writing the web zip package.');
  assert.equal(items[1].lines.length, 8592);
  assert.deepEqual([items[2].type, items[2].num], ['line', 8594]);

  // Expand group rows back into lines: nothing is lost.
  const expanded = items.flatMap(it => it.type === 'group' ? it.lines.map(l => l.line) : [it.line]);
  assert.deepEqual(expanded, lines);
});

test('groupLogLines keeps short runs and interleaved output ungrouped', () => {
  const lines = [
    'Writing the web zip package. - 1 of 10',
    'Writing the web zip package. - 2 of 10',
    'Error: disk space low',
    'Writing the web zip package. - 3 of 10',
    'Writing the web zip package. - 4 of 10',
    'Writing the web zip package. - 5 of 10',
  ];
  const items = groupLogLines(lines.map((line, i) => ({ line, num: i + 1 })));
  assert.deepEqual(items.map(i => i.type), ['line', 'line', 'line', 'group']);
  assert.equal(items[3].count, 3);
  assert.equal(items[3].firstNum, 4);
  assert.equal(items[3].lastNum, 6);
});

test('groupLogLines works with filtered entries preserving original line numbers and string inputs', () => {
  const filtered = [
    { line: 'Writing the web zip package. - 1 of 9', num: 4 },
    { line: 'Writing the web zip package. - 2 of 9', num: 5 },
    { line: 'Writing the web zip package. - 3 of 9', num: 6 },
  ];
  const grouped = groupLogLines(filtered);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].firstNum, 4);
  assert.equal(grouped[0].lastNum, 6);

  const strings = groupLogLines(['a', 'Writing the web zip package. - 1 of 4', 'Writing the web zip package. - 2 of 4', 'Writing the web zip package. - 3 of 4']);
  assert.deepEqual(strings.map(s => s.type), ['line', 'group']);
  assert.equal(strings[1].firstNum, 2);
});

test('appendLogChunk handles carriage-return progress streams as separate lines', () => {
  const chunk = 'Writing the web zip package. - 1 of 5\rWriting the web zip package. - 2 of 5\rpartial';
  const out = appendLogChunk(chunk, '', false);
  assert.deepEqual(out.lines, ['Writing the web zip package. - 1 of 5', 'Writing the web zip package. - 2 of 5']);
  assert.equal(out.pending, 'partial');
});
