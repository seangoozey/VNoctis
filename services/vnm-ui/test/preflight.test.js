import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  formatBytes,
  lintStatusLabel,
  preflightSummaryLine,
  riskBadge,
} from '../src/utils/preflight.js';
import { failedBuildRouteLabel } from '../src/lib/lanes.js';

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

test('Build Options dialog shows preflight below build inputs and SDK status without breaking layout tests', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  assert.match(modal, /<CompressionOptions gameId=\{gameId\} onChange=\{handleCompressionChange\} \/>[\s\S]{0,220}<GameSdkStatus gameId=\{gameId\} \/>[\s\S]{0,16000}<WebPreflight\s+gameId=\{gameId\}[\s\S]*?\/>/);
  assert.match(modal, /max-h-\[90vh\] overflow-y-auto/);
  const panel = source('src/components/WebPreflight.jsx');
  assert.match(panel, /api\.get\(`\/games\/\$\{gameId\}\/preflight\$\{laneQuery\}`/);
  assert.match(panel, /api\.post\(`\/games\/\$\{gameId\}\/preflight`, body\)/);
  assert.match(panel, /\.\.\.\(hostRelease \? \{ hostRelease \} : \{\}\)/);
  assert.match(panel, /api\.post\(`\/games\/\$\{gameId\}\/preflight\/lint`/);
  assert.match(panel, /isAdmin && \(/);
  assert.match(panel, /Static heuristics and lint cannot prove/);
});

test('Target-SDK lint section is hidden when plugin registry mode is active', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  assert.match(modal, /<WebPreflight\s+gameId=\{gameId\}[\s\S]*?pluginMode=\{Boolean\(lanePreviewSdk\?\.lanePreview\?\.flags\?\.pluginRegistry\)\}[\s\S]*?laneOverride=\{laneOverride\}[\s\S]*?onReportChange=\{setBuildPreflightData\}\s*\/>/);
  const panel = source('src/components/WebPreflight.jsx');
  assert.match(panel, /export default function WebPreflight\(\{ gameId, pluginMode = false, laneOverride = '', hostRelease = null, onReportChange = null, usePatches = true, compressAssets = true, legacyImageLookup = null, onLegacyImageLookupChange = null, lookupScanTick = 0 \}\)/);
  assert.match(panel, /\{!pluginMode && \(\s*<div className="mt-3 border-t border-white\/10 pt-3" data-testid="target-sdk-lint-section">/);
  assert.match(panel, /Static heuristics cannot prove a game works in a browser; the lane build and verifier determine playability\./);
});

test('Preflight labels lane host scans, lane overrides, and build-route failure context', () => {
  const panel = source('src/components/WebPreflight.jsx');
  assert.match(panel, /host SDK <span className="font-mono text-gray-200">\{report\.targetRelease \|\| '—'\}<\/span>/);
  assert.match(panel, /data-testid="preflight-stale-banner"/);
  assert.match(panel, /currentScanTargetRelease/);
  assert.match(panel, /\[gameId, isAdmin, laneOverride, hostRelease, usePatches, compressAssets, legacyImageLookup\]/);

  const modal = source('src/components/GameDetailModal.jsx');
  assert.match(modal, /game\.activeWebHostSdkVersion/);
  assert.match(modal, /\{failedBuildRouteLabel\(f\)\}/);
  assert.match(modal, /Auto — pick safe destination/);
  assert.match(modal, /Browser verification gate is on: every build stages as candidate first\./);

  assert.equal(failedBuildRouteLabel({
    lane: 'py2-pyapp', hostSdkVersion: '7.6.3', sdkTarget: '7.6.3', usePatches: true,
    createdAt: '2026-12-29T10:00:00.000Z',
  }), 'Lane py2-pyapp (host SDK 7.6.3) · 2026-12-29');
  assert.equal(failedBuildRouteLabel({
    sdkTarget: '8.5.2', usePatches: false, createdAt: '2026-12-28T00:00:00.000Z',
  }), 'SDK 8.5.2 · patches off · 2026-12-28');
  assert.equal(failedBuildRouteLabel({}), 'SDK target not recorded');
});
