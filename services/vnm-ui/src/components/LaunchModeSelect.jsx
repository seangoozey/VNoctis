import { LAUNCH_MODE_OPTIONS, effectiveLaunchMode, hasPresentWebArtifact, MODE_BADGES } from '../lib/launchMode';

/**
 * Admin-only production launch-mode selector in GameDetailModal (Manager).
 * Writes PATCH /library/:id { launchMode } via onChange(nextMode).
 */
export default function LaunchModeSelect({ game, saving = false, onChange }) {
  const mode = LAUNCH_MODE_OPTIONS.some((o) => o.value === game?.launchMode) ? game.launchMode : 'auto';
  const selectedOpt = LAUNCH_MODE_OPTIONS.find((o) => o.value === mode);
  const eff = effectiveLaunchMode(game);
  const effBadge = MODE_BADGES[eff];

  let extraHint = '';
  if (mode === 'auto') {
    if (eff === 'web') {
      const target = game?.builtSdkTarget || null;
      extraHint = `Currently resolves to Web${target ? ` (built with SDK ${target})` : ''}.`;
    } else {
      extraHint = !hasPresentWebArtifact(game)
        ? 'Currently Untested: web build files are not present on disk.'
        : game?.buildSource === 'prebuilt-zip'
          ? 'Currently Untested: prebuilt web ZIPs start Untested until explicitly set to Web only.'
          : 'Currently Untested: target build SDK is below the auto Web minimum (7.6) or build is missing.';
    }
  } else if (mode === 'native' && game?.nativeCapable === false) {
    extraHint = 'Note: preflight did not find a usable Linux runtime; Gallery will hide this game until native compatibility changes.';
  }

  return (
    <div
      className="mb-5 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/60 px-4 py-3 flex flex-wrap items-center gap-3"
      data-testid="launch-mode-panel"
    >
      <label htmlFor="launch-mode-select" className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
        Gallery launch mode
      </label>
      <select
        id="launch-mode-select"
        data-testid="launch-mode-select"
        value={mode}
        disabled={saving}
        onChange={(e) => onChange(e.target.value)}
        className="px-3 py-1.5 rounded-lg bg-white dark:bg-gray-900 border border-gray-300 dark:border-gray-600 text-sm font-medium text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/50 cursor-pointer disabled:opacity-50"
      >
        {LAUNCH_MODE_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
      <span className={`px-2.5 py-0.5 rounded-full text-xs font-medium ${effBadge.colorClass}`} data-testid="launch-mode-effective-badge">
        Plays: {effBadge.label}
      </span>
      <p className="w-full text-xs text-gray-500 dark:text-gray-400 m-0">
        {saving ? 'Saving launch mode…' : `${selectedOpt.hint} ${extraHint}`.trim()}
      </p>
    </div>
  );
}
