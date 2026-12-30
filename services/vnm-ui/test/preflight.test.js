import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  formatBytes,
  lintStatusLabel,
  preflightSummaryLine,
  riskBadge,
} from '../src/utils/preflight.js';

const source = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('risk badges and lint labels distinguish static and engine lint outcomes', () => {
  assert.equal(riskBadge('incompatible').label, 'Browser-incompatible');
  assert.equal(riskBadge('high').label, 'High web risk');
  assert.equal(riskBadge('moderate').label, 'Moderate web risk');
  assert.equal(riskBadge('low').label, 'Low static risk');
  assert.equal(riskBadge(undefined).label, 'Not scanned');

  assert.equal(lintStatusLabel(null).label, 'Not run');
  assert.equal(lintStatusLabel({ status: 'completed', issueCount: 0 }).label, 'Lint clean (0 notes)');
  assert.match(lintStatusLabel({ status: 'completed', issueCount: 14753 }).label, /14,753 lint notes/);
  assert.equal(lintStatusLabel({ status: 'timeout' }).label, 'Lint timed out');
  assert.equal(lintStatusLabel({ status: 'error' }).label, 'Lint failed to complete');
});

test('summary and byte formatting handle real-world preflight numbers', () => {
  assert.equal(formatBytes(296759220 * 10), '2.76 GB');
  assert.equal(formatBytes(0), '0 MB');
  const line = preflightSummaryLine({
    counts: { scripts: 1669, images: 14696, videos: 112 },
    checks: { progressive: { externalizedImageCount: 14696 } },
  });
  assert.match(line, /1,669 scripts · 14,696 images · 112 videos · 14,696 externalized/);
});

test('Build Options dialog shows preflight below SDK status without breaking layout tests', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  assert.match(modal, /<CompressionOptions gameId=\{gameId\} onChange=\{handleCompressionChange\} \/>[\s\S]{0,220}<GameSdkStatus gameId=\{gameId\} \/>[\s\S]{0,4000}<WebPreflight gameId=\{gameId\}[^>]*\/>/);
  assert.match(modal, /max-h-\[90vh\] overflow-y-auto/);
  const panel = source('src/components/WebPreflight.jsx');
  assert.match(panel, /api\.get\(`\/games\/\$\{gameId\}\/preflight`/);
  assert.match(panel, /api\.post\(`\/games\/\$\{gameId\}\/preflight`, \{\}\)/);
  assert.match(panel, /api\.post\(`\/games\/\$\{gameId\}\/preflight\/lint`/);
  assert.match(panel, /isAdmin && \(/);
  assert.match(panel, /Static heuristics and lint cannot prove/);
});

test('Target-SDK lint section is hidden when plugin registry mode is active', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  assert.match(modal, /<WebPreflight gameId=\{gameId\} pluginMode=\{Boolean\(lanePreviewSdk\?\.lanePreview\?\.flags\?\.pluginRegistry\)\} \/>/);
  const panel = source('src/components/WebPreflight.jsx');
  assert.match(panel, /export default function WebPreflight\(\{ gameId, pluginMode = false \}\)/);
  assert.match(panel, /\{!pluginMode && \(\s*<div className="mt-3 border-t border-white\/10 pt-3" data-testid="target-sdk-lint-section">/);
  assert.match(panel, /Static heuristics cannot prove a game works in a browser; the lane build and verifier determine playability\./);
});
