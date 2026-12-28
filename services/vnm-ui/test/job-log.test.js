import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('groupLogLines collapses [compressor] tick spam and Creating package runs, keeps summary lines visible', () => {
  const compSpam = Array.from({ length: 400 }, (_, i) => `[compressor] ${i + 1}/400 (${Math.floor(((i + 1) / 400) * 100)}%) — saved ${i} MB so far (90% of original), 0 reused`);
  const pkgSpam = Array.from({ length: 25 }, () => 'Creating package...');
  const zipSpam = Array.from({ length: 12 }, (_, i) => `Creating package... - ${i + 1} of 12`);
  const lines = [
    '[compressor] Scanning game for compressible images',
    ...compSpam,
    '[compressor] ✅ Done in 42.1s — saved 120 MB (70% of original)',
    ...pkgSpam,
    ...zipSpam,
    '[vnm-builder] Publishing completed files',
  ];
  const items = groupLogLines(lines.map((line, i) => ({ line, num: i + 1 })));
  assert.deepEqual(items.map(i => i.type), ['line', 'group', 'line', 'group', 'group', 'line']);
  assert.equal(items[1].count, 400);
  assert.equal(items[1].label, '[compressor] progress');
  assert.equal(items[1].firstProgress, 1);
  assert.equal(items[1].lastProgress, 400);
  assert.match(items[2].line, /✅ Done in 42\.1s/);
  assert.equal(items[3].count, 25);
  assert.equal(items[4].count, 12);

  // Expanding all groups recovers exact input sequence.
  const expanded = items.flatMap(it => it.type === 'group' ? it.lines.map(l => l.line) : [it.line]);
  assert.deepEqual(expanded, lines);
});

test('groupLogLines groups interleaved different compressors/totals separately and preserves non-spam errors', () => {
  const lines = [
    'Error: permission denied on image_1.png',
    '[compressor] 1/10 (10%) — saved 1 MB',
    '[compressor] 2/10 (20%) — saved 2 MB',
    '[compressor] 3/10 (30%) — saved 3 MB',
    '[vnm-builder] Packaging step',
  ];
  const items = groupLogLines(lines.map((line, i) => ({ line, num: i + 1 })));
  assert.deepEqual(items.map(i => i.type), ['line', 'group', 'line']);
  assert.match(items[0].line, /Error: permission denied/);
});

test('useBuildLog fetches 8MB pages back-to-back and commits once with loadingHistory gate', () => {
  const hook = readFileSync(new URL('../src/hooks/useBuildLog.js', import.meta.url), 'utf8');
  assert.match(hook, /maxBytes=\$\{MAX_PAGE_BYTES\}/);
  assert.match(hook, /MAX_RETAINED_LOG_LINES = 500000/);
  assert.match(hook, /loadingHistory: false/);
  assert.match(hook, /if \(lastDone\) return;/);
});

test('BuildLog page pins header and lazy-mounts group rows only when open', () => {
  const page = readFileSync(new URL('../src/pages/BuildLog.jsx', import.meta.url), 'utf8');
  assert.match(page, /h-screen overflow-hidden/);
  assert.match(page, /sticky top-0 z-20 shrink-0/);
  assert.match(page, /function LogGroup\(/);
  assert.match(page, /\{open && \(/);
});
