import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isGameNewerThanHost, laneHostRelease, py3HostPreview } from '../src/lib/lanes.js';

const source = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('isGameNewerThanHost compares major.minor.patch releases for py3-modern host guard', () => {
  assert.equal(laneHostRelease('py3-modern'), '8.6.2');
  assert.equal(isGameNewerThanHost('8.6.2.26112614', '8.6.2'), false);
  assert.equal(isGameNewerThanHost('8.2.3.24061702', '8.6.2'), false);
  assert.equal(isGameNewerThanHost('8.7.0.1', '8.6.2'), true);
  assert.equal(isGameNewerThanHost('8.6.3', '8.6.2'), true);
  assert.equal(isGameNewerThanHost(null, '8.6.2'), false);
  assert.equal(isGameNewerThanHost('8.7.0', null), false);
});

test('Build Options disables Start Build and shows host block banner for incompatible hosts/preflight', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  assert.match(modal, /startBuildBlockedByHost = hostTooOldForBuild \|\| preflightBlocksForBuild/);
  assert.match(modal, /disabled=\{!buildOptions\.ready \|\| buildSubmitting \|\| buildTriggered \|\| startBuildBlockedByHost\}/);
  assert.match(modal, /data-testid="build-host-block-banner"/);
  assert.match(modal, /onReportChange=\{setBuildPreflightData\}/);
  const preflight = source('src/components/WebPreflight.jsx');
  assert.match(preflight, /onReportChange\)\s*onReportChange\(data\)/);
  assert.match(preflight, /data-testid="preflight-rpyc-ast-line"/);
});

test('py3HostPreview applies override, preflight auto, then lane default precedence', () => {
  assert.deepEqual(py3HostPreview('py2-pyapp', '8.5.2', '8.6.2', '8.5.2'), {
    hostRelease: '7.6.3', sourceLabel: 'lane fixed',
  });
  assert.deepEqual(py3HostPreview('py3-modern', '8.5.2', '8.6.2', null), {
    hostRelease: '8.5.2', sourceLabel: 'manual override',
  });
  assert.deepEqual(py3HostPreview('py3-modern', '', '8.6.2', '8.5.2'), {
    hostRelease: '8.5.2', sourceLabel: 'auto from preflight',
  });
  assert.deepEqual(py3HostPreview('py3-modern', '', '8.6.2', '8.6.2'), {
    hostRelease: '8.6.2', sourceLabel: 'lane default',
  });
  assert.deepEqual(py3HostPreview('py3-modern', '', '8.6.2', null), {
    hostRelease: '8.6.2', sourceLabel: 'lane default',
  });
});

test('Build Options renders py3 host selector and passes manual override to build and preflight', () => {
  const modal = source('src/components/GameDetailModal.jsx');
  assert.match(modal, /data-testid="build-py3-host-select"/);
  assert.match(modal, /data-testid="build-py3-host-release"/);
  assert.match(modal, /hostRelease: py3HostOverride/);
  assert.match(modal, /hostRelease=\{py3HostOverride \|\| null\}/);
});
