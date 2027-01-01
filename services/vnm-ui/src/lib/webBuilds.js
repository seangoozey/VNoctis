import { hasPresentWebArtifact } from './launchMode.js';

export function buildStateBadge(buildStatus) {
  switch (buildStatus) {
    case 'queued': return { label: 'Queued', className: 'bg-gray-500/20 text-gray-700 dark:text-gray-200' };
    case 'building': return { label: 'Building…', className: 'bg-blue-500/20 text-blue-700 dark:text-blue-300' };
    case 'failed': return { label: 'Build failed ✗', className: 'bg-red-600/15 text-red-700 dark:text-red-300' };
    case 'succeeded': return { label: 'Built ✓', className: 'bg-emerald-600/15 text-emerald-700 dark:text-emerald-300' };
    default: return { label: 'Unknown build state', className: 'bg-gray-500/20 text-gray-700 dark:text-gray-200' };
  }
}

export function playwrightStateBadge(playwrightStatus) {
  switch (playwrightStatus) {
    case 'passed': return { label: 'Verified ✓', className: 'bg-green-600/15 text-green-700 dark:text-green-300' };
    case 'failed': return { label: 'Verification failed ✗', className: 'bg-red-600/15 text-red-700 dark:text-red-300' };
    case 'timeout': return { label: 'Verification timeout', className: 'bg-amber-500/20 text-amber-800 dark:text-amber-200' };
    case 'error': return { label: 'Verifier error', className: 'bg-red-600/15 text-red-700 dark:text-red-300' };
    case 'running':
    case 'queued': return { label: 'Verifying…', className: 'bg-amber-500/20 text-amber-800 dark:text-amber-200' };
    default: return { label: 'Not run', className: 'bg-gray-500/20 text-gray-700 dark:text-gray-200' };
  }
}

/**
 * Compute Test Play / Promote / verification action availability for a
 * candidate build entry produced by collectWebBuilds.
 */
export function candidateActionState(c = {}) {
  const buildStatus = c.buildStatus || 'succeeded';
  const playwrightStatus = c.playwrightStatus || 'not-run';
  const buildActive = buildStatus === 'queued' || buildStatus === 'building';
  const verifyRunning = playwrightStatus === 'running' || playwrightStatus === 'queued';
  const artifactsAvailable = c.removedAt == null && buildStatus === 'succeeded' && c.artifactsAvailable !== false;
  const canTestPlay = artifactsAvailable;
  const canPromote = artifactsAvailable && !verifyRunning;
  const promoteNeedsWarning = canPromote && playwrightStatus !== 'passed';
  const canVerify = artifactsAvailable && !verifyRunning && !buildActive;
  const canRemove = !buildActive;
  return { buildStatus, playwrightStatus, canTestPlay, canPromote, promoteNeedsWarning, canVerify, canRemove, verifyRunning, buildActive };
}

/**
 * Pick screenshot filenames for the evidence modal from the full evidence report
 * first (its top-level `screenshots` list includes menu/exception/late shots),
 * falling back to concise summary names or the common verifier filenames.
 */
export function evidenceScreenshotNames(reportData = null, playwrightSummary = null) {
  const clean = (list) => (Array.isArray(list) ? list : []).filter(n =>
    typeof n === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.(?:png|jpe?g)$/i.test(n) && !n.includes('..')
  );
  const fromReport = [...new Set(clean(reportData?.screenshots))];
  if (fromReport.length) return fromReport.slice(0, 8);
  const fromSummary = [...new Set(clean(playwrightSummary?.screenshots))];
  if (fromSummary.length) return fromSummary.slice(0, 8);
  return ['before.png', 'menu.png', 'movie.png', 'exception.png', 'late-exception.png', 'boot-timeout.png'];
}

/**
 * Format the game-patch (patch-store) status for display above the plugins list.
 * Returns { state: 'patched'|'unpatched'|'unknown', text: string }.
 */
export function formatPatchSummary(patches) {
  if (patches && patches.patched === true) {
    const count = Number.isFinite(Number(patches.count)) ? Number(patches.count) : (Array.isArray(patches.names) ? patches.names.length : 0);
    const names = Array.isArray(patches.names) ? patches.names.filter(n => typeof n === 'string' && n) : [];
    const extra = count > names.length ? ` (+${count - names.length} more)` : '';
    const namesText = names.length ? `: ${names.join(', ')}${extra}` : '';
    return { state: 'patched', text: `Patched — ${count} patch${count === 1 ? '' : 'es'} applied${namesText}` };
  }
  if (patches && patches.patched === false) {
    return { state: 'unpatched', text: 'Not patched (no game patches applied to this build)' };
  }
  return { state: 'unknown', text: 'Not recorded (older build)' };
}

/**
 * Normalize the active web build plus retained candidate/previous builds into
 * one ordered list for Build Status: active first, then other builds.
 */
export function collectWebBuilds(game) {
  const list = [];
  if (hasPresentWebArtifact(game)) {
    const dir = game.webBuildDirName || game.directoryName || null;
    const isZip = game.buildSource === 'prebuilt-zip';
    const hostSdk = game.activeWebHostSdkVersion || game.builtSdkTarget || null;
    list.push({
      key: 'active',
      isActive: true,
      candidateId: null,
      sdkTarget: game.builtSdkTarget || null,
      hostSdkVersion: hostSdk,
      sdkLabel: isZip ? 'Prebuilt ZIP (SDK not recorded)' : (hostSdk ? `SDK ${hostSdk}` : 'SDK not recorded'),
      builtAt: game.builtAt || null,
      sizeBytes: null, // measured on demand via /build-artifact-size
      jobId: game.activeBuildJobId || null,
      patchRevision: game.builtPatchRevision ?? null,
      source: game.buildSource || 'builder',
      webBuildPath: game.webBuildPath || (dir ? `/web-builds/${dir}` : ''),
      verdict: null,
      label: game.webBuildLabel || null,
      notes: game.webBuildNotes || null,
      lane: game.activeWebLane || null,
      offlineSupported: game.activeWebOfflineSupported == null ? null : Boolean(game.activeWebOfflineSupported),
      buildStatus: 'succeeded',
      playwrightStatus: game.activeWebPlaywrightStatus || 'not-run',
      playwrightSummary: game.activeWebPlaywrightSummary || null,
      pluginSummary: Array.isArray(game.activeWebPluginSummary) ? game.activeWebPluginSummary : null,
      patches: game.activeWebPatches || null,
      normalizerSummary: game.activeWebNormalizerSummary || null,
      videoExternalizedCount: game.activeWebVideoExternalizedCount != null ? Number(game.activeWebVideoExternalizedCount) : null,
      evidenceCandidateId: game.activeWebEvidenceCandidateId || null,
    });
  }
  const others = Array.isArray(game?.candidates) ? game.candidates : [];
  for (const c of others) {
    const sdkLabelSource = c.hostSdkVersion || c.sdkTarget || null;
    list.push({
      key: c.id,
      isActive: false,
      candidateId: c.id,
      sdkTarget: c.sdkTarget || null,
      hostSdkVersion: c.hostSdkVersion || c.sdkTarget || null,
      sdkLabel: sdkLabelSource ? `SDK ${sdkLabelSource}` : 'SDK not recorded',
      builtAt: c.builtAt || c.createdAt || null,
      completedAt: c.completedAt || null,
      createdAt: c.createdAt || null,
      sizeBytes: c.sizeBytes != null ? Number(c.sizeBytes) : null,
      jobId: c.jobId || null,
      patchRevision: c.patchRevision ?? null,
      source: 'builder',
      webBuildPath: c.webBuildPath,
      verdict: c.verdict || 'untested',
      label: c.label || null,
      notes: c.notes || null,
      lane: c.lane || null,
      sourceProfile: c.sourceProfile || null,
      buildStatus: c.buildStatus || 'succeeded',
      playwrightStatus: c.playwrightStatus || 'not-run',
      playwrightSummary: c.playwrightSummary || null,
      failureSummary: c.failureSummary || null,
      normalizerSummary: c.normalizerSummary || null,
      pluginSummary: Array.isArray(c.pluginSummary) ? c.pluginSummary : null,
      patches: c.patches || null,
      videoExternalizedCount: c.videoExternalizedCount != null ? Number(c.videoExternalizedCount) : null,
      offlineSupported: c.offlineSupported == null ? null : Boolean(c.offlineSupported),
      saveDomain: c.saveDomain || null,
      artifactsAvailable: c.artifactsAvailable !== undefined ? Boolean(c.artifactsAvailable) : (c.removedAt == null && (c.buildStatus || 'succeeded') === 'succeeded'),
      removedAt: c.removedAt || null,
    });
  }
  return list;
}
