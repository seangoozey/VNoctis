import { useEffect, useRef, useState, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api from '../hooks/useApi';
import { getBuildStatusBadge } from '../lib/utils';
import { effectiveLaunchMode, hasPresentWebArtifact, MODE_BADGES } from '../lib/launchMode';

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

function formatBytes(bytes) {
  if (bytes == null || Number.isNaN(Number(bytes))) return '—';
  const n = Number(bytes);
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

const ARTIFACT_STATE_META = {
  present: { label: 'Present on disk', className: 'bg-blue-600 text-white' },
  deleted: { label: 'Files removed', className: 'bg-gray-500 text-white' },
  abandoned: { label: 'Abandoned', className: 'bg-amber-600 text-white' },
  none: { label: 'No web files', className: 'bg-gray-500 text-white' },
};

const EVENT_LABELS = {
  removed: 'Removed web files',
  abandoned: 'Abandoned web build',
  'zip-imported': 'Imported prebuilt web ZIP',
  'candidate-built': 'Built candidate',
  'candidate-promoted': 'Promoted candidate',
  'candidate-removed': 'Removed candidate',
};

const VERDICT_LABELS = {
  untested: 'Untested',
  working: 'Working',
  broken: 'Broken',
};

/**
 * Inline confirmation dialog with optional reason input (app-styled, no browser confirm).
 */
function ReasonConfirmDialog({ title, message, reason, onReasonChange, confirmLabel, danger = true, busy, onConfirm, onCancel }) {
  return (
    <div className="fixed inset-0 z-[85] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4" onClick={(e) => { if (e.target === e.currentTarget && !busy) onCancel?.(); }}>
      <div role="dialog" aria-modal="true" aria-label={title} className="bg-gray-900 text-white rounded-xl border border-white/15 shadow-2xl w-full max-w-md p-5 space-y-4">
        <div className="space-y-2">
          <h3 className="text-base font-semibold">{title}</h3>
          {message && <p className="text-xs text-gray-300 leading-relaxed">{message}</p>}
          {onReasonChange && (
            <input
              type="text"
              value={reason}
              maxLength={500}
              onChange={(e) => onReasonChange(e.target.value)}
              placeholder="Optional reason (recorded in artifact history)"
              className="w-full mt-1 px-3 py-2 rounded-lg bg-white/10 border border-white/15 text-xs text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500/50"
            />
          )}
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onCancel} disabled={busy} className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-white/10 hover:bg-white/20 text-gray-200 disabled:opacity-50">Cancel</button>
          <button type="button" onClick={onConfirm} disabled={busy} data-testid="reason-confirm-accept" className={`px-3.5 py-1.5 text-xs font-semibold rounded-lg text-white disabled:opacity-50 ${danger ? 'bg-red-600 hover:bg-red-500' : 'bg-blue-600 hover:bg-blue-500'}`}>
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Admin Build Status manager in GameDetailModal:
 *   1. Last build job outcome (BuildJob status, timing, error, log)
 *   2. Active web files on disk (webArtifactState, SDK target, builtAt, size)
 *   3. Pointer to Gallery production launch mode
 * Plus explicit file removal/abandon, prebuilt web ZIP import, candidate build
 * management (test-play, verdict, reversible promote, remove), and audit history.
 */
export default function BuildStatusSection({ game, compression, onClose, onRefresh, onRebuild }) {
  const navigate = useNavigate();
  const bd = game?.buildDetails || null;
  const statusBadge = getBuildStatusBadge(game?.buildStatus);
  const activeBadge = ARTIFACT_STATE_META[game?.webArtifactState] || ARTIFACT_STATE_META.none;
  const effMode = effectiveLaunchMode(game);
  const effBadge = MODE_BADGES[effMode];
  const sdkUsed = game?.builtSdkTarget || bd?.sdkTarget || null;
  const patchChanged = Number(game?.builtPatchRevision || 0) !== Number(game?.patchRevision || 0)
    && game?.webArtifactState !== 'deleted' && game?.webArtifactState !== 'abandoned';

  const [sizeInfo, setSizeInfo] = useState(null);
  const [sizeLoading, setSizeLoading] = useState(false);
  const [dialog, setDialog] = useState(null); // { kind: 'remove'|'abandon'|'promote', candidate? }
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [zipBusy, setZipBusy] = useState(false);
  const [zipError, setZipError] = useState('');
  const [candidates, setCandidates] = useState(Array.isArray(game?.candidates) ? game.candidates : []);
  const zipInputRef = useRef(null);

  useEffect(() => {
    setCandidates(Array.isArray(game?.candidates) ? game.candidates : []);
  }, [game?.candidates]);

  const loadSize = useCallback(async () => {
    if (!game?.id) return;
    setSizeLoading(true);
    try {
      const info = await api.get(`/library/${game.id}/build-artifact-size`);
      setSizeInfo(info);
    } catch { /* keep previous */ }
    finally { setSizeLoading(false); }
  }, [game?.id]);

  useEffect(() => { loadSize(); }, [loadSize, game?.webArtifactState, game?.builtAt]);

  const refreshAll = useCallback(async () => {
    await loadSize();
    await onRefresh?.();
  }, [loadSize, onRefresh]);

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

  const openDialog = (kind, candidate = null) => {
    setReason('');
    setActionError('');
    setDialog({ kind, candidate });
  };

  const runDialogAction = async () => {
    if (!dialog || busy) return;
    setBusy(true);
    setActionError('');
    try {
      if (dialog.kind === 'remove' || dialog.kind === 'abandon') {
        const state = dialog.kind === 'remove' ? 'deleted' : 'abandoned';
        await api.delete(`/library/${game.id}/build-artifacts`, { state, reason: reason.trim() || null });
      } else if (dialog.kind === 'promote') {
        await api.post(`/library/${game.id}/candidates/${dialog.candidate.id}/promote`);
      } else if (dialog.kind === 'delete-candidate') {
        await api.delete(`/library/${game.id}/candidates/${dialog.candidate.id}`);
      }
      setDialog(null);
      await refreshAll();
    } catch (err) {
      setActionError(err.message || 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerdictChange = async (candidateId, verdict) => {
    setCandidates(prev => prev.map(c => c.id === candidateId ? { ...c, verdict } : c));
    try {
      const updated = await api.post(`/library/${game.id}/candidates/${candidateId}/verdict`, { verdict });
      setCandidates(prev => prev.map(c => c.id === candidateId ? updated : c));
    } catch (err) {
      setActionError(err.message || 'Could not save verdict.');
    }
  };

  const handleZipSelected = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || zipBusy) return;
    setZipError('');
    setZipBusy(true);
    try {
      const form = new FormData();
      form.append('file', file);
      await api.upload(`/library/${game.id}/web-build-zip`, form);
      await refreshAll();
    } catch (err) {
      setZipError(err.message || 'Web ZIP import failed.');
    } finally {
      setZipBusy(false);
    }
  };

  const artifactPresent = hasPresentWebArtifact(game);

  return (
    <section
      className="mb-5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900/60 px-4 py-3"
      data-testid="build-status-section"
      aria-label="Build status"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 m-0">Build &amp; web artifacts</h3>
        <div className="flex flex-wrap items-center gap-2">
          {onRebuild && (
            <button
              type="button"
              onClick={onRebuild}
              disabled={['queued', 'building'].includes(game?.buildStatus)}
              data-testid="build-status-rebuild"
              className="px-2.5 py-1 rounded-md text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50"
            >
              Rebuild web…
            </button>
          )}
          <input ref={zipInputRef} type="file" accept=".zip" className="hidden" data-testid="zip-import-input" onChange={handleZipSelected} />
          <button
            type="button"
            onClick={() => zipInputRef.current?.click()}
            disabled={zipBusy}
            data-testid="artifact-action-zip"
            className="px-2.5 py-1 rounded-md text-xs font-medium bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-800 dark:text-gray-100 disabled:opacity-50"
          >
            {zipBusy ? 'Importing ZIP…' : 'Import prebuilt web ZIP'}
          </button>
          {artifactPresent && (
            <>
              <button
                type="button"
                onClick={() => openDialog('remove')}
                data-testid="artifact-action-remove"
                className="px-2.5 py-1 rounded-md text-xs font-medium bg-red-600/10 text-red-700 dark:text-red-300 hover:bg-red-600/20"
              >
                Remove build files
              </button>
              <button
                type="button"
                onClick={() => openDialog('abandon')}
                data-testid="artifact-action-abandon"
                className="px-2.5 py-1 rounded-md text-xs font-medium bg-amber-600/15 text-amber-800 dark:text-amber-300 hover:bg-amber-600/25"
              >
                Abandon web build
              </button>
            </>
          )}
        </div>
      </div>

      {/* 3-fact summary */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 text-xs">
        {/* 1. Last build job */}
        <div className="rounded-md border border-gray-200 dark:border-gray-700/70 p-2.5">
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <span className="font-semibold text-gray-700 dark:text-gray-200">Last build job</span>
            <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${statusBadge.colorClass}`} data-testid="build-status-result-badge">
              {statusBadge.label}
            </span>
          </div>
          <dl className="space-y-1 m-0">
            <div><dt className="inline text-gray-500 dark:text-gray-400">Finished: </dt><dd className="inline text-gray-900 dark:text-gray-100">{formatDateTime(bd?.jobCompletedAt)}</dd></div>
            <div><dt className="inline text-gray-500 dark:text-gray-400">Duration: </dt><dd className="inline text-gray-900 dark:text-gray-100" title={bd?.jobStartedAt ? `Started ${formatDateTime(bd.jobStartedAt)}` : undefined}>{formatDuration(bd?.jobStartedAt, bd?.jobCompletedAt)}</dd></div>
            <div><dt className="inline text-gray-500 dark:text-gray-400">Job SDK: </dt><dd className="inline text-gray-900 dark:text-gray-100">{bd?.sdkTarget || '—'}</dd></div>
          </dl>
          {game?.buildJobId && (
            <Link to={`/build-log/${game.buildJobId}`} onClick={onClose} className="inline-block mt-1.5 text-blue-600 dark:text-blue-400 hover:underline font-medium">
              View build log
            </Link>
          )}
          {bd?.error && (
            <div className="mt-2 rounded-md bg-red-500/10 border border-red-500/30 px-2 py-1.5 text-[11px] text-red-700 dark:text-red-300 font-mono whitespace-pre-wrap break-words max-h-24 overflow-y-auto" data-testid="build-status-error">
              {String(bd.error).slice(0, 800)}
            </div>
          )}
          {game?.buildStatus === 'failed' && effMode === 'native' && (
            <p className="mt-2 mb-0 text-[11px] text-amber-700 dark:text-amber-300" data-testid="build-failed-native-note">
              Web build failed — production is Native-only; Gallery is unaffected.
            </p>
          )}
        </div>

        {/* 2. Active web build on disk */}
        <div className="rounded-md border border-gray-200 dark:border-gray-700/70 p-2.5">
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <span className="font-semibold text-gray-700 dark:text-gray-200">Active web build on disk</span>
            <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${activeBadge.className}`} data-testid="active-web-artifact-state" data-state={game?.webArtifactState || 'none'}>
              {activeBadge.label}
            </span>
          </div>
          <dl className="space-y-1 m-0">
            <div><dt className="inline text-gray-500 dark:text-gray-400">Built at: </dt><dd className="inline text-gray-900 dark:text-gray-100">{game.builtAt ? formatDateTime(game.builtAt) : 'No successful build'}</dd></div>
            <div><dt className="inline text-gray-500 dark:text-gray-400">SDK target: </dt><dd className="inline text-gray-900 dark:text-gray-100">{game?.builtSdkTarget || (game?.buildSource === 'prebuilt-zip' ? 'Prebuilt ZIP (untracked SDK)' : sdkUsed || '—')}</dd></div>
            <div><dt className="inline text-gray-500 dark:text-gray-400">Size on disk: </dt><dd className="inline text-gray-900 dark:text-gray-100" data-testid="active-web-artifact-size">{sizeLoading && !sizeInfo ? 'Measuring…' : sizeInfo ? formatBytes(sizeInfo.bytes) : '—'}</dd>
              <button type="button" onClick={loadSize} className="ml-1.5 text-blue-600 dark:text-blue-400 hover:underline" title="Refresh measured size">↻</button>
            </div>
            <div><dt className="inline text-gray-500 dark:text-gray-400">Patches: </dt><dd className={`inline font-medium ${patchChanged ? 'text-amber-600 dark:text-amber-400' : 'text-gray-900 dark:text-gray-100'}`}>
              {game?.builtPatchRevision === -1 ? 'built without patches' : `rev ${game?.builtPatchRevision ?? 0} / rev ${game?.patchRevision ?? 0} current`}{patchChanged ? ' (changed)' : ''}
            </dd></div>
          </dl>
          <p className="mt-1.5 mb-0 text-[11px] text-gray-500 dark:text-gray-400">{compressionText}</p>
          {!artifactPresent && game?.webArtifactReason && (
            <p className="mt-1 mb-0 text-[11px] text-gray-500 dark:text-gray-400">Reason: {game.webArtifactReason}{game?.webArtifactFreedBytes != null ? ` · reclaimed ${formatBytes(game.webArtifactFreedBytes)}` : ''}</p>
          )}
        </div>

        {/* 3. Gallery production mode */}
        <div className="rounded-md border border-gray-200 dark:border-gray-700/70 p-2.5">
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <span className="font-semibold text-gray-700 dark:text-gray-200">Gallery production</span>
            <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${effBadge.colorClass}`}>{effBadge.label}</span>
          </div>
          <p className="m-0 text-[11px] text-gray-600 dark:text-gray-300 leading-relaxed">
            Gallery uses the Gallery launch mode set below — it is independent of candidate test builds and last job status.
          </p>
          {game?.sourceMissing && (
            <p className="mt-2 mb-0 text-[11px] text-amber-700 dark:text-amber-300 font-medium">Source folder missing on last scan (marked sourceMissing; source, patches and build history retained).</p>
          )}
        </div>
      </div>

      {actionError && <p role="alert" className="mt-2 mb-0 text-xs text-red-600 dark:text-red-400">{actionError}</p>}
      {zipError && <p role="alert" className="mt-2 mb-0 text-xs text-red-600 dark:text-red-400 break-words" data-testid="zip-import-error">{zipError}</p>}

      {/* Candidate build slots */}
      <div className="mt-4 pt-3 border-t border-gray-200 dark:border-gray-700/70" data-testid="candidates-list">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200 m-0">Candidate builds ({candidates.length})</h4>
          <span className="text-[11px] text-gray-500 dark:text-gray-400">Test SDK or patch builds without replacing the active web build</span>
        </div>
        {candidates.length === 0 ? (
          <p className="m-0 text-[11px] text-gray-500 dark:text-gray-400">No candidates yet. In Build Options choose Candidate slot (or Auto with a different SDK target / patches disabled).</p>
        ) : (
          <ul className="space-y-2 m-0 p-0 list-none">
            {candidates.map((c) => (
              <li key={c.id} data-candidate-id={c.id} className="candidate-row rounded-md border border-gray-200 dark:border-gray-700 p-2.5 text-xs flex flex-wrap items-center gap-2 justify-between">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-gray-900 dark:text-gray-100">SDK {c.sdkTarget || 'unknown'}</span>
                    <span className="text-gray-500 dark:text-gray-400">· {formatBytes(c.sizeBytes)}</span>
                    <span className="text-gray-500 dark:text-gray-400">· {formatDateTime(c.builtAt || c.createdAt)}</span>
                  </div>
                  <p className="m-0 text-[11px] font-mono text-gray-500 dark:text-gray-400 break-all">{c.webBuildPath}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <label className="flex items-center gap-1 text-[11px] text-gray-500 dark:text-gray-400">
                    Verdict
                    <select
                      value={c.verdict || 'untested'}
                      data-testid="candidate-verdict-select"
                      onChange={(e) => handleVerdictChange(c.id, e.target.value)}
                      className="px-1.5 py-1 rounded bg-white dark:bg-gray-900 border border-gray-300 dark:border-gray-600 text-xs text-gray-900 dark:text-white"
                    >
                      {Object.entries(VERDICT_LABELS).map(([val, label]) => <option key={val} value={val}>{label}</option>)}
                    </select>
                  </label>
                  {c.jobId && (
                    <Link to={`/build-log/${c.jobId}`} onClick={onClose} className="text-blue-600 dark:text-blue-400 hover:underline font-medium">Log</Link>
                  )}
                  <button
                    type="button"
                    onClick={() => { onClose?.(); navigate(`/play/${game.id}?candidate=${c.id}`); }}
                    data-testid="candidate-test-play"
                    className="px-2.5 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white font-medium"
                  >
                    Test Play
                  </button>
                  <button
                    type="button"
                    onClick={() => openDialog('promote', c)}
                    data-testid="candidate-promote"
                    className="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium"
                  >
                    Promote
                  </button>
                  <button
                    type="button"
                    onClick={() => openDialog('delete-candidate', c)}
                    data-testid="candidate-delete"
                    className="px-2.5 py-1 rounded bg-red-600/10 text-red-700 dark:text-red-300 hover:bg-red-600/20 font-medium"
                  >
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Audit events */}
      {Array.isArray(game?.artifactEvents) && game.artifactEvents.length > 0 && (
        <details className="mt-3 text-xs">
          <summary className="cursor-pointer font-medium text-gray-600 dark:text-gray-300">Artifact history ({game.artifactEvents.length})</summary>
          <ul className="mt-2 space-y-1 m-0 p-0 list-none text-[11px] text-gray-500 dark:text-gray-400">
            {game.artifactEvents.map((ev) => (
              <li key={ev.id} className="flex flex-wrap gap-x-2">
                <span className="font-medium text-gray-700 dark:text-gray-300">{EVENT_LABELS[ev.action] || ev.action}</span>
                <span>{formatDateTime(ev.createdAt)}</span>
                {ev.bytesFreed > 0 && <span>· reclaimed {formatBytes(ev.bytesFreed)}</span>}
                {ev.reason && <span className="w-full">“{ev.reason}”</span>}
              </li>
            ))}
          </ul>
        </details>
      )}

      {dialog && (
        <ReasonConfirmDialog
          title={dialog.kind === 'remove' ? 'Remove web build files?'
            : dialog.kind === 'abandon' ? 'Abandon web build?'
              : dialog.kind === 'promote' ? 'Promote candidate to active web build?'
                : 'Remove candidate build?'}
          message={dialog.kind === 'remove'
            ? 'Deletes the active web build files from disk. Build history, logs, builtAt, and SDK target are kept. Gallery web play stops until a new build finishes.'
            : dialog.kind === 'abandon'
              ? 'Removes the web build files and records this web build as abandoned. Switch to Native only to keep Gallery play active.'
              : dialog.kind === 'promote'
                ? 'The current active web build moves into this candidate slot, so promotion is reversible by promoting again.'
                : 'Deletes this candidate folder from disk. Active web build is unaffected.'}
          reason={reason}
          onReasonChange={dialog.kind === 'remove' || dialog.kind === 'abandon' ? setReason : undefined}
          confirmLabel={dialog.kind === 'remove' ? 'Remove files' : dialog.kind === 'abandon' ? 'Mark abandoned' : dialog.kind === 'promote' ? 'Promote' : 'Remove candidate'}
          danger={dialog.kind !== 'promote'}
          busy={busy}
          onConfirm={runDialogAction}
          onCancel={() => setDialog(null)}
        />
      )}
    </section>
  );
}
