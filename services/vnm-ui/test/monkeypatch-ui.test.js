import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { monkeypatchBlocksAuto, defaultPromoteOnPass } from '../src/lib/lanes.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('monkeypatchBlocksAuto blocks high-risk and native-only, allows review/none/missing', () => {
  assert.equal(monkeypatchBlocksAuto(null), false);
  assert.equal(monkeypatchBlocksAuto({}), false);
  assert.equal(monkeypatchBlocksAuto({ level: 'none' }), false);
  assert.equal(monkeypatchBlocksAuto({ level: 'review', highRisk: false, nativeOnly: false }), false);
  assert.equal(monkeypatchBlocksAuto({ level: 'high-risk', highRisk: true }), true);
  assert.equal(monkeypatchBlocksAuto({ level: 'native-only', nativeOnly: true }), true);
  // Summary flags still protect when level string was stripped or reordered.
  assert.equal(monkeypatchBlocksAuto({ highRisk: true }), true);
  assert.equal(monkeypatchBlocksAuto({ nativeOnly: true }), true);
});

test('defaultPromoteOnPass turns off when monkeypatch screening blocks auto-promotion', () => {
  assert.equal(defaultPromoteOnPass('auto', '', true, false), true);
  assert.equal(defaultPromoteOnPass('auto', '', true, true), false);
  assert.equal(defaultPromoteOnPass('candidate', '', true, false), false);
  assert.equal(defaultPromoteOnPass('auto', 'py2-pyapp', true, false), false);
});

test('Build Options, Build Status, and WebPreflight render monkeypatch guard UI', () => {
  const modal = read('../src/components/GameDetailModal.jsx');
  assert.ok(modal.includes('data-testid="build-monkeypatch-warning"'));
  assert.ok(modal.includes('monkeypatchBlocksAuto'));
  const status = read('../src/components/BuildStatusSection.jsx');
  assert.ok(status.includes('data-testid="monkeypatch-screen-banner"'));
  assert.ok(status.includes('data-testid="monkeypatch-native-badge"'));
  assert.ok(status.includes('data-testid="monkeypatch-highrisk-badge"'));
  assert.ok(status.includes('data-testid="monkeypatch-findings-list"'));
  const preflight = read('../src/components/WebPreflight.jsx');
  assert.ok(preflight.includes('data-testid="preflight-monkeypatch-summary"'));
});
