import { hasPresentWebArtifact } from './launchMode.js';

/**
 * Normalize the active web build plus retained candidate/previous builds into
 * one ordered list for Build Status: active first, then other builds.
 */
export function collectWebBuilds(game) {
  const list = [];
  if (hasPresentWebArtifact(game)) {
    const dir = game.webBuildDirName || game.directoryName || null;
    const isZip = game.buildSource === 'prebuilt-zip';
    list.push({
      key: 'active',
      isActive: true,
      candidateId: null,
      sdkTarget: game.builtSdkTarget || null,
      sdkLabel: isZip ? 'Prebuilt ZIP (SDK not recorded)' : (game.builtSdkTarget ? `SDK ${game.builtSdkTarget}` : 'SDK not recorded'),
      builtAt: game.builtAt || null,
      sizeBytes: null, // measured on demand via /build-artifact-size
      jobId: game.activeBuildJobId || null,
      patchRevision: game.builtPatchRevision ?? null,
      source: game.buildSource || 'builder',
      webBuildPath: game.webBuildPath || (dir ? `/web-builds/${dir}` : ''),
      verdict: null,
      label: game.webBuildLabel || null,
      notes: game.webBuildNotes || null,
    });
  }
  const others = Array.isArray(game?.candidates) ? game.candidates : [];
  for (const c of others) {
    list.push({
      key: c.id,
      isActive: false,
      candidateId: c.id,
      sdkTarget: c.sdkTarget || null,
      sdkLabel: c.sdkTarget ? `SDK ${c.sdkTarget}` : 'SDK not recorded',
      builtAt: c.builtAt || c.createdAt || null,
      sizeBytes: c.sizeBytes != null ? Number(c.sizeBytes) : null,
      jobId: c.jobId || null,
      patchRevision: null,
      source: 'builder',
      webBuildPath: c.webBuildPath,
      verdict: c.verdict || 'untested',
      label: c.label || null,
      notes: c.notes || null,
    });
  }
  return list;
}
