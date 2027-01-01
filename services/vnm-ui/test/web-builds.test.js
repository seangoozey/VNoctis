import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collectWebBuilds, evidenceScreenshotNames } from '../src/lib/webBuilds.js';

test('collectWebBuilds lists active first with its own jobId and SDK, then every retained build with SDK labels', () => {
  const game = {
    buildStatus: 'built',
    webArtifactState: 'present',
    webBuildDirName: 'game-dir',
    webBuildPath: '/web-builds/game-dir',
    builtSdkTarget: '7.6.3',
    builtAt: '2026-12-27T10:00:00.000Z',
    activeBuildJobId: 'job-promoted',
    buildJobId: 'job-older-failed',
    buildSource: 'builder',
    candidates: [
      { id: 'c1', dirName: '.vnm-candidates/g/c1', webBuildPath: '/web-builds/.vnm-candidates/g/c1', jobId: 'job-c1', sdkTarget: '7.4.11', builtAt: '2026-12-27T09:00:00.000Z', sizeBytes: '2048', verdict: 'working' },
      { id: 'c2', dirName: '.vnm-candidates/g/c2', webBuildPath: '/web-builds/.vnm-candidates/g/c2', jobId: 'job-c2', sdkTarget: '8.5.2', builtAt: '2026-12-26T09:00:00.000Z', sizeBytes: null, verdict: null },
    ],
  };
  const builds = collectWebBuilds(game);
  assert.equal(builds.length, 3);
  assert.equal(builds[0].isActive, true);
  assert.equal(builds[0].jobId, 'job-promoted', 'active card links to the job that produced these files, not latest job');
  assert.equal(builds[0].sdkLabel, 'SDK 7.6.3');
  assert.deepEqual(builds.slice(1).map(b => [b.candidateId, b.sdkLabel, b.sizeBytes, b.verdict]), [
    ['c1', 'SDK 7.4.11', 2048, 'working'],
    ['c2', 'SDK 8.5.2', null, 'untested'],
  ]);
});

test('collectWebBuilds keeps other builds listed even when active files were removed, and falls back to webBuildPath dir', () => {
  const removed = {
    buildStatus: 'built',
    webArtifactState: 'deleted',
    webBuildPath: '/web-builds/game-dir',
    directoryName: 'game-dir',
    candidates: [{ id: 'c1', sdkTarget: '7.6.3', webBuildPath: '/web-builds/.vnm-candidates/g/c1' }],
  };
  assert.equal(collectWebBuilds({ ...removed, webArtifactState: 'present' })[0].webBuildPath, '/web-builds/game-dir');
  const builds = collectWebBuilds(removed);
  assert.equal(builds.length, 1);
  assert.equal(builds[0].isActive, false);
  assert.equal(builds[0].sdkLabel, 'SDK 7.6.3');

  const prebuilt = collectWebBuilds({ buildStatus: 'built', webArtifactState: 'present', buildSource: 'prebuilt-zip', webBuildPath: '/web-builds/z', builtAt: '2026-12-20' });
  assert.equal(prebuilt[0].sdkLabel, 'Prebuilt ZIP (SDK not recorded)');
});

test('BuildLog UI supports full-line viewing and collapsed progress groups', () => {
  const logPage = readFileSync(new URL('../src/pages/BuildLog.jsx', import.meta.url), 'utf8');
  const hook = readFileSync(new URL('../src/hooks/useBuildLog.js', import.meta.url), 'utf8');
  assert.match(hook, /MAX_RETAINED_LOG_LINES/);
  assert.match(logPage, /groupLogLines/);
  assert.match(logPage, /log-show-all-toggle/);
  assert.match(logPage, /<details/);
  assert.doesNotMatch(logPage, /<details open/);
});

test('GameSdkStatus exposes downloaded SDK dropdown with Recommended and Target and no 7.6.3 text preset', () => {
  const sdkStatus = readFileSync(new URL('../src/components/GameSdkStatus.jsx', import.meta.url), 'utf8');
  assert.match(sdkStatus, /sdk-target-select/);
  assert.match(sdkStatus, /buildSdkTargetChoices/);
  assert.match(sdkStatus, /api\.get\('\/sdk'/);
  assert.doesNotMatch(sdkStatus, /sdk-target-763/);
  assert.doesNotMatch(sdkStatus, /sdk-target-input/);
});

test('Candidate test play disables Ren\'Py offline service worker and uses candidate build identity', () => {
  const player = readFileSync(new URL('../src/pages/Player.jsx', import.meta.url), 'utf8');
  assert.match(player, /candidate\.builtAt \|\| candidate\.id/);
  assert.match(player, /vnmBuild=\$\{encodeURIComponent\(iframeBuildVersion\)\}/);
  assert.doesNotMatch(player, /vnmBuild=\$\{encodeURIComponent\(game\.builtAt/);

  const nginx = readFileSync(new URL('../nginx.conf', import.meta.url), 'utf8');
  const candBlock = nginx.match(/location \^~ \/web-builds\/\.vnm-candidates\/ \{([\s\S]*?)\n    \}/);
  assert.ok(candBlock, 'candidate nginx location present');
  assert.match(candBlock[1], /\/candidate-play\.js\?v=VNM_SAVE_SYNC_VERSION/);
  assert.match(candBlock[1], /\/save-sync\.js\?v=VNM_SAVE_SYNC_VERSION/, 'candidate test-play mounts save-sync into its isolated domain');
  assert.ok(candBlock[1].indexOf('/candidate-play.js') < candBlock[1].indexOf('/save-sync.js'),
    'offline SW suppression must run before save-sync.js');
  assert.match(candBlock[1], /never the live SaveSyncState catalog|isolated sidecar/);
  assert.match(candBlock[1], /Cache-Control "no-store"/);
  assert.match(nginx, /location = \/candidate-play\.js/);
});

test('candidate-play.js suppresses RenPy offline SW, delegates other registrations, and unregisters old candidate SWs', async () => {
  const { runInNewContext } = await import('node:vm');
  const code = readFileSync(new URL('../public/candidate-play.js', import.meta.url), 'utf8');
  const unregistered = [];
  const nativeCalls = [];
  const regs = [
    { scope: 'https://example.test/web-builds/.vnm-candidates/g/c1/', unregister: async () => { unregistered.push('candidate'); } },
    { scope: 'https://example.test/web-builds/SomeGame/', unregister: async () => { unregistered.push('active'); } },
  ];
  const nativeRegister = (url, opts) => { nativeCalls.push([url, opts]); return Promise.resolve('native-reg'); };
  const mockNavigator = { serviceWorker: {
    getRegistrations: async () => regs,
    register: nativeRegister,
  } };
  runInNewContext(code, { navigator: mockNavigator, Promise });

  const sw = mockNavigator.serviceWorker;
  const pending = sw.register('./service-worker.js', { updateViaCache: 'all' });
  assert.ok(pending instanceof Promise);
  const raced = await Promise.race([pending.then(() => 'resolved'), new Promise(r => setTimeout(() => r('pending'), 50))]);
  assert.equal(raced, 'pending', 'RenPy offline SW registration never resolves or rejects');

  const other = await sw.register('/other-worker.js');
  assert.equal(other, 'native-reg');
  assert.deepEqual(nativeCalls, [['/other-worker.js', undefined]]);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(unregistered, ['candidate'], 'only candidate-scope workers unregistered, active worker untouched');
});

test('Candidate test play interface explicitly warns saves will not carry over on promotion', () => {
  const player = readFileSync(new URL('../src/pages/Player.jsx', import.meta.url), 'utf8');
  assert.match(player, /Game saves from Test Play will not carry over on promotion/);
  assert.match(player, /data-testid="candidate-save-notice"/);
  const bsec = readFileSync(new URL('../src/components/BuildStatusSection.jsx', import.meta.url), 'utf8');
  assert.match(bsec, /Saves made here do not carry over on promotion/);
});

test('Build Status exposes label/notes editors, Build History drawer, and Build Options label input', () => {
  const bsec = readFileSync(new URL('../src/components/BuildStatusSection.jsx', import.meta.url), 'utf8');
  assert.match(bsec, /function BuildMetaEditor\(/);
  assert.match(bsec, /data-testid="build-history-drawer"/);
  assert.match(bsec, /data-testid="retired-build-item"/);
  assert.match(bsec, /data-testid="build-meta-label-input"/);
  assert.match(bsec, /data-testid="build-meta-notes-input"/);
  assert.match(bsec, /\/build-meta/);
  const modal = readFileSync(new URL('../src/components/GameDetailModal.jsx', import.meta.url), 'utf8');
  assert.match(modal, /data-testid="build-label-input"/);
  assert.match(modal, /buildLabel: buildLabel\.trim\(\)/);

  const list = collectWebBuilds({
    webArtifactState: 'present', builtSdkTarget: '8.5.2', webBuildLabel: 'Active lbl', webBuildNotes: 'Active note',
    candidates: [{ id: 'c1', sdkTarget: '7.4.11', label: 'Cand lbl', notes: 'Cand note' }],
  });
  assert.equal(list[0].label, 'Active lbl');
  assert.equal(list[0].notes, 'Active note');
  assert.equal(list[1].label, 'Cand lbl');
  assert.equal(list[1].notes, 'Cand note');
});

test('Navbar Jobs button has house-style amber color and icon matching Native and Users buttons', () => {
  const nav = readFileSync(new URL('../src/components/Navbar.jsx', import.meta.url), 'utf8');
  assert.match(nav, /data-testid="navbar-jobs-link"/);
  const block = nav.match(/data-testid="navbar-jobs-link"([\s\S]*?)<\/Link>/) || nav.match(/data-testid="navbar-jobs-link"([\s\S]*?)<\/span>/);
  const jobsIdx = nav.indexOf('data-testid="navbar-jobs-link"');
  const segment = nav.slice(jobsIdx, jobsIdx + 650);
  assert.match(segment, /bg-amber-600 hover:bg-amber-500/);
  assert.match(segment, /<svg className="h-4 w-4"/);
  assert.match(segment, /<span className="hidden sm:inline">Jobs<\/span>/);
  assert.doesNotMatch(segment, /bg-gray-700/);
});

test('Failed build attempts appear in Build History and pre-build warning box', () => {
  const bsec = readFileSync(new URL('../src/components/BuildStatusSection.jsx', import.meta.url), 'utf8');
  assert.match(bsec, /data-testid="failed-build-item"/);
  assert.match(bsec, /data-testid="failed-builds-list"/);
  assert.match(bsec, /game\.failedBuilds/);
  const modal = readFileSync(new URL('../src/components/GameDetailModal.jsx', import.meta.url), 'utf8');
  assert.match(modal, /data-testid="build-options-failed-history"/);
  assert.match(modal, /game\.failedBuilds\.slice\(0, 3\)/);
});

test('patch summary formatting and placement just above the plugins list', async () => {
  const { formatPatchSummary } = await import('../src/lib/webBuilds.js');
  assert.deepEqual(formatPatchSummary({ patched: true, count: 2, names: ['A', 'B'] }), {
    state: 'patched', text: 'Patched — 2 patches applied: A, B',
  });
  assert.deepEqual(formatPatchSummary({ patched: true, count: 1, names: ['Only'] }), {
    state: 'patched', text: 'Patched — 1 patch applied: Only',
  });
  assert.equal(formatPatchSummary({ patched: true, count: 4, names: ['A', 'B'] }).text, 'Patched — 4 patches applied: A, B (+2 more)');
  assert.equal(formatPatchSummary({ patched: false, count: 0 }).state, 'unpatched');
  assert.equal(formatPatchSummary(null).state, 'unknown');

  const game = {
    buildStatus: 'built', webArtifactState: 'present', webBuildDirName: 'g',
    activeWebPatches: { patched: true, count: 1, names: ['ActivePatch'] },
    candidates: [
      { id: 'c1', patches: { patched: false, count: 0 } },
      { id: 'c2' },
    ],
  };
  const list = collectWebBuilds(game);
  assert.equal(list[0].patches.patched, true);
  assert.equal(list[1].patches.patched, false);
  assert.equal(list[2].patches, null);

  const bsec = readFileSync(new URL('../src/components/BuildStatusSection.jsx', import.meta.url), 'utf8');
  const block = bsec.slice(bsec.indexOf('function PluginSummaryBlock'), bsec.indexOf('function VerificationDetailsBlock'));
  const patchLineIdx = block.indexOf('data-testid="build-patched-line"');
  const pluginsLineIdx = block.indexOf('Plugins applied (');
  assert.ok(patchLineIdx > -1 && pluginsLineIdx > -1 && patchLineIdx < pluginsLineIdx, 'patch line renders above Plugins applied');
  assert.match(bsec, /<PluginSummaryBlock plugins=\{game\.activeWebPluginSummary\} patches=\{game\.activeWebPatches\} \/>/);
  assert.match(bsec, /<PluginSummaryBlock plugins=\{b\.pluginSummary\} patches=\{b\.patches\} \/>/);
});

test('evidenceScreenshotNames prefers report.json list and rejects traversal or non-image names', () => {
  assert.deepEqual(
    evidenceScreenshotNames({ screenshots: ['before.png', 'menu.png', 'exception.png', '../secret.png', 'x.svg', '..\\evil.png'] }, null),
    ['before.png', 'menu.png', 'exception.png'],
  );
  assert.deepEqual(evidenceScreenshotNames({ screenshots: [] }, { screenshots: ['before.png', 'movie.png'] }), ['before.png', 'movie.png']);
  assert.ok(evidenceScreenshotNames(null, null).includes('menu.png'));
});

test('Build Status flushes dirty notes before promote and renders promoted build history records', () => {
  const bsec = readFileSync(new URL('../src/components/BuildStatusSection.jsx', import.meta.url), 'utf8');
  assert.match(bsec, /candidateSaversRef\.current\.get\(b\.candidateId\)/);
  assert.match(bsec, /registerSaver=\{registerCandidateSaver\}/);
  assert.match(bsec, /evidenceScreenshotNames\(reportData, candidate\.playwrightSummary\)/);
  assert.match(bsec, /data-testid="promoted-builds-list"/);
  assert.match(bsec, /data-testid="promoted-build-item"/);
});
