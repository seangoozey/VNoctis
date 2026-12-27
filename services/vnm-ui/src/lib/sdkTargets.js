export const RECOMMENDED_SDK = '8.5.2';
export const DEFAULT_POLICY_VALUE = '__policy__';

function compareReleaseDesc(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pb[i] - pa[i];
  }
  return 0;
}

/**
 * Build the ordered dropdown choices for per-game SDK target selection:
 *  1. Recommended (8.5.2)
 *  2. Target — game original version
 *  3. All other downloaded/cached SDK releases (newest first, group "Downloaded SDKs")
 *  4. Current override target if it is not already listed (e.g. a target that is not cached yet)
 *  5. Default policy sentinel (clears the per-game override)
 */
export function buildSdkTargetChoices({ policy, targetRelease, originalRelease, cachedReleases = [] }) {
  const choices = [];
  const seen = new Set();

  const push = (value, label, kind, group = null) => {
    if (seen.has(value)) return;
    seen.add(value);
    choices.push({ value, label, kind, group });
  };

  push(RECOMMENDED_SDK, `Recommended (${RECOMMENDED_SDK})`, 'recommended');
  if (originalRelease) push(originalRelease, `Target (game original ${originalRelease})`, 'original');

  const others = [...new Set(
    (Array.isArray(cachedReleases) ? cachedReleases : [])
      .filter(r => typeof r === 'string' && /^\d+\.\d+\.\d+$/.test(r))
  )].sort(compareReleaseDesc);
  for (const r of others) push(r, `SDK ${r}`, 'cached', 'Downloaded SDKs');

  if (policy === 'game-override' && targetRelease && !seen.has(targetRelease)) {
    push(targetRelease, `SDK ${targetRelease} (current target${others.includes(targetRelease) ? '' : ', not downloaded'})`, 'current');
  }

  choices.push({
    value: DEFAULT_POLICY_VALUE,
    label: `Default policy${targetRelease ? ` (currently ${targetRelease})` : ''}`,
    kind: 'policy',
    group: null,
  });
  return choices;
}
