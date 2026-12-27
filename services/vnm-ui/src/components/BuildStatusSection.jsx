import { Link } from 'react-router-dom';
import { getBuildStatusBadge } from '../lib/utils';

function formatDateTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-US', {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function formatDuration(start, end) {
  if (!start || !end) return '—';
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
}

/**
 * Admin Build Status section in GameDetailModal: result, when and how the game
 * was built (SDK target, asset compression, patch revision, duration), and errors.
 */
export default function BuildStatusSection({ game, compression, onClose }) {
  const bd = game?.buildDetails || null;
  const statusBadge = getBuildStatusBadge(game?.buildStatus);
  const sdkUsed = game?.builtSdkTarget || bd?.sdkTarget || null;
  const patchChanged = Number(game?.builtPatchRevision || 0) !== Number(game?.patchRevision || 0) && game?.buildStatus !== 'not_built';

  const compressionText = (() => {
    const parts = [];
    if (bd?.compressAssets === true) parts.push('Asset compression requested');
    else if (bd?.compressAssets === false) parts.push('Uncompressed build requested');
    else parts.push('Build options not recorded');

    if (compression?.compressed === true) parts.push(`compressed on disk (${compression.reusableImages} reusable images)`);
    else if (compression?.compressed === false) parts.push('uncompressed on disk');
    if (bd?.forceRecompress) parts.push('force recompress');
    return parts.join(' · ');
  })();

  const patchesText = (() => {
    if (bd?.patchCount != null) {
      return bd.patchCount === 0 ? 'No patches applied' : `${bd.patchCount} patch${bd.patchCount === 1 ? '' : 'es'} applied`;
    }
    return game?.enabledPatchCount > 0 ? `${game.enabledPatchCount} enabled now` : 'None recorded';
  })();

  return (
    <section
      className="mb-5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900/60 px-4 py-3"
      data-testid="build-status-section"
      aria-label="Build status"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2.5">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 m-0">Build status</h3>
          <span className={`px-2.5 py-0.5 rounded-full text-xs font-medium ${statusBadge.colorClass}`} data-testid="build-status-result-badge">
            {statusBadge.label}
          </span>
        </div>
        {game?.buildJobId && (
          <Link
            to={`/build-log/${game.buildJobId}`}
            onClick={onClose}
            className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
          >
            View build log
          </Link>
        )}
      </div>

      <dl className="grid grid-cols-1 sm:grid-cols-3 gap-x-4 gap-y-2.5 text-xs m-0">
        <div>
          <dt className="text-gray-500 dark:text-gray-400 font-medium">Last successful build</dt>
          <dd className="text-gray-900 dark:text-gray-100 font-medium mt-0.5">{game?.builtAt ? formatDateTime(game.builtAt) : 'No successful build'}</dd>
        </div>
        <div>
          <dt className="text-gray-500 dark:text-gray-400 font-medium">Build duration</dt>
          <dd className="text-gray-900 dark:text-gray-100 font-medium mt-0.5" title={bd?.jobStartedAt ? `Started ${formatDateTime(bd.jobStartedAt)}` : undefined}>
            {formatDuration(bd?.jobStartedAt, bd?.jobCompletedAt)}
          </dd>
        </div>
        <div>
          <dt className="text-gray-500 dark:text-gray-400 font-medium">Patch state</dt>
          <dd className={`font-medium mt-0.5 ${patchChanged ? 'text-amber-600 dark:text-amber-400' : 'text-gray-900 dark:text-gray-100'}`}>
            {`rev ${game?.builtPatchRevision ?? 0} built / rev ${game?.patchRevision ?? 0} current`}
            {patchChanged ? ' (rebuild needed)' : ''}
          </dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-gray-500 dark:text-gray-400 font-medium">How built — SDK &amp; compression</dt>
          <dd className="text-gray-900 dark:text-gray-100 font-medium mt-0.5">
            {sdkUsed ? `Ren'Py SDK ${sdkUsed}` : 'SDK target not recorded'}
            {game?.sdkTargetRelease ? ` (per-game override: ${game.sdkTargetRelease})` : ''}
            <span className="block text-gray-500 dark:text-gray-400 font-normal mt-0.5">{compressionText}</span>
          </dd>
        </div>
        <div>
          <dt className="text-gray-500 dark:text-gray-400 font-medium">Patches</dt>
          <dd
            className="text-gray-900 dark:text-gray-100 font-medium mt-0.5 truncate"
            title={bd?.patchNames?.length ? bd.patchNames.join(', ') : undefined}
          >
            {patchesText}
          </dd>
        </div>
      </dl>

      {bd?.error && (
        <div className="mt-3 rounded-md bg-red-500/10 border border-red-500/30 px-3 py-2 text-xs text-red-700 dark:text-red-300 font-mono whitespace-pre-wrap break-words" data-testid="build-status-error">
          {String(bd.error).slice(0, 800)}
        </div>
      )}

      <p className="mt-3 mb-0 text-[11px] text-gray-500 dark:text-gray-400">
        Web build status describes the browser export only — Gallery launch mode below decides how Gallery plays this game.
      </p>
    </section>
  );
}
