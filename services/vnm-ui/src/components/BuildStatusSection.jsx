import { useEffect, useRef, useState, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api from '../hooks/useApi';
import { getBuildStatusBadge } from '../lib/utils';
import { hasPresentWebArtifact } from '../lib/launchMode';
import { collectWebBuilds, buildStateBadge, playwrightStateBadge, candidateActionState, formatPatchSummary, evidenceScreenshotNames } from '../lib/webBuilds';
import { laneBadgeInfo, monkeypatchBlocksAuto } from '../lib/lanes';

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

const VERDICT_LABELS = {
  untested: { label: 'Untested', className: 'bg-yellow-500/20 text-yellow-800 dark:text-yellow-300' },
  working: { label: 'Working', className: 'bg-green-600/15 text-green-700 dark:text-green-300' },
  broken: { label: 'Broken', className: 'bg-red-600/15 text-red-700 dark:text-red-300' },
};

const ARTIFACT_STATE_LABELS = {
  present: 'Present on disk',
  deleted: 'Files removed',
  abandoned: 'Abandoned',
  none: 'No active web build',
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
              placeholder="Optional reason (recorded in build history)"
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

function PluginSummaryBlock({ plugins, patches }) {
  const list = Array.isArray(plugins) ? plugins : [];
  if (list.length === 0 && !patches) return null;
  const patchInfo = formatPatchSummary(patches);
  const applied = list.filter(p => p?.status === 'applied');
  const other = list.filter(p => p && p.status !== 'applied');
  return (
    <div className="w-full text-[11px] text-gray-600 dark:text-gray-300 space-y-1" data-testid="plugin-summary-block">
      <p className="m-0" data-testid="build-patched-line" data-patched={patchInfo.state}>
        <span className={`font-medium ${patchInfo.state === 'patched' ? 'text-emerald-700 dark:text-emerald-300' : 'text-gray-700 dark:text-gray-200'}`}>
          Game patches:
        </span>{' '}
        <span className={patchInfo.state === 'unknown' ? 'text-gray-400 dark:text-gray-500' : ''}>{patchInfo.text}</span>
      </p>
      {list.length > 0 && (
      <p className="m-0">
        <span className="font-medium text-gray-700 dark:text-gray-200">Plugins applied ({applied.length}):</span>{' '}
        <span className="font-mono break-words">{applied.map(p => p.id).join(', ') || 'none'}</span>
      </p>
      )}
      {other.length > 0 && (
        <details className="text-gray-500 dark:text-gray-400">
          <summary className="cursor-pointer select-none inline">Skipped / not run ({other.length})</summary>
          <ul className="m-0 mt-1 pl-4 space-y-0.5 list-disc font-mono">
            {other.map(p => <li key={p.id}>{p.id}{p.reason ? ` (${p.reason})` : ` [${p.status}]`}</li>)}
          </ul>
        </details>
      )}
    </div>
  );
}

function VerificationDetailsBlock({ b, onEvidence, testIdPrefix }) {
  const pw = b?.playwrightSummary || null;
  if (!pw) return null;
  return (
    <details className="mt-1 w-full rounded-md border border-gray-200 dark:border-gray-700 bg-white/60 dark:bg-gray-900/50 px-2.5 py-1.5 text-[11px]" data-testid={`${testIdPrefix}-verification-details`}>
      <summary className="cursor-pointer text-gray-600 dark:text-gray-300 select-none">
        Verification details{pw.metrics?.bootMs != null ? ` · boot ${(pw.metrics.bootMs / 1000).toFixed(1)}s` : ''}{pw.durationMs != null ? ` · took ${Math.round(pw.durationMs / 1000)}s` : ''}
      </summary>
      <div className="mt-1.5 space-y-1 text-gray-600 dark:text-gray-300">
        <p className="m-0">Checks: {Object.entries(pw.checks || {}).map(([k, val]) => `${k}=${val}`).join(', ') || '—'}</p>
        <p className="m-0">Renderer: {pw.metrics?.renderer || '—'} (config.gl2={String(pw.metrics?.configGl2 ?? '—')}, WebGL2={pw.metrics?.webgl2Available == null ? '—' : pw.metrics.webgl2Available ? 'yes' : 'no'}) · save roundtrip: {pw.metrics?.localSaveRoundtrip === true ? 'passed' : pw.metrics?.localSaveRoundtrip === false ? 'failed' : 'not run'}</p>
        {pw.metrics?.runtimeExceptionSummary && <p className="m-0 text-red-600 dark:text-red-300 break-words">Exception screen: {pw.metrics.runtimeExceptionSummary}</p>}
        {pw.metrics?.videoDimensions && <p className="m-0">Video probe: {pw.metrics.videoDimensions[0]}×{pw.metrics.videoDimensions[1]} · advanced {(pw.metrics.videoCurrentTimeDelta || 0).toFixed(2)}s{pw.metrics.probeVideo ? ` (${pw.metrics.probeVideo})` : ''}</p>}
        {pw.metrics?.movieSkipReason && <p className="m-0">Movie probe skipped: {pw.metrics.movieSkipReason}</p>}
        {pw.fatalError && <p className="m-0 text-red-600 dark:text-red-300 break-words">{pw.fatalError}</p>}
        {(pw.consoleErrors || []).slice(0, 4).map((ce, idx) => <p key={idx} className="m-0 font-mono text-[10px] text-amber-700 dark:text-amber-300 break-words">{String(ce).slice(0, 240)}</p>)}
        <div>
          <button type="button" onClick={onEvidence} data-testid={`${testIdPrefix}-evidence-button`} className="mt-1 px-2 py-1 rounded bg-indigo-600/15 text-indigo-700 dark:text-indigo-200 hover:bg-indigo-600/25 font-medium">
            View evidence report &amp; screenshots
          </button>
        </div>
      </div>
    </details>
  );
}

async function fetchEvidenceImageObjectUrl(evidencePath, name, signal) {
  const headers = {};
  const token = localStorage.getItem('vnm-token');
  if (token) headers.Authorization = `Bearer ${token}`;
  const imgRes = await fetch(`/api/v1${evidencePath}/${encodeURIComponent(name)}`, { headers, signal });
  if (!imgRes.ok) return null;
  const blob = await imgRes.blob();
  return URL.createObjectURL(blob);
}

function CandidateEvidenceModal({ gameId, candidate, onClose }) {
  const [report, setReport] = useState(null);
  const [reportError, setReportError] = useState(null);
  const [images, setImages] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const objectUrls = [];
    const controller = new AbortController();
    const evidenceOwnerId = candidate.evidenceCandidateId || candidate.candidateId;
    const evidencePath = `/library/${gameId}/candidates/${evidenceOwnerId}/evidence`;
    (async () => {
      let reportData = null;
      try {
        reportData = await api.get(evidencePath, { signal: controller.signal });
        if (!cancelled) setReport(reportData);
      } catch (err) {
        if (!cancelled && err?.name !== 'AbortError') setReportError(err?.message || 'Could not load evidence report.');
      }
      const screenshotList = evidenceScreenshotNames(reportData, candidate.playwrightSummary);
      for (const shotName of screenshotList) {
        try {
          const imgUrl = await fetchEvidenceImageObjectUrl(evidencePath, shotName, controller.signal);
          if (imgUrl) {
            objectUrls.push(imgUrl);
            if (!cancelled) setImages(prev => [...prev, { name: shotName, url: imgUrl }]);
          }
        } catch { /* skip individual screenshot */ }
      }
      if (!cancelled) setLoading(false);
    })();
    return () => { cancelled = true; controller.abort(); objectUrls.forEach(u => URL.revokeObjectURL(u)); };
  }, [gameId, candidate.candidateId, candidate.evidenceCandidateId]);

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div role="dialog" aria-modal="true" aria-label="Verification evidence" className="bg-gray-900 text-white rounded-xl border border-white/15 shadow-2xl w-full max-w-3xl max-h-[85vh] overflow-y-auto p-5 space-y-3" data-testid="candidate-evidence-modal">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-base font-semibold m-0">Verification evidence — {candidate.label || candidate.sdkLabel}</h3>
          <button type="button" onClick={onClose} className="px-2.5 py-1 text-xs rounded bg-white/10 hover:bg-white/20">Close</button>
        </div>
        {loading && <p className="text-xs text-gray-400 m-0">Loading evidence…</p>}
        {!loading && !report && reportError && <p className="text-xs text-amber-300 m-0" data-testid="candidate-evidence-report-error">{reportError}</p>}
        {!loading && !report && !reportError && <p className="text-xs text-gray-400 m-0">No evidence report loaded for this candidate.</p>}
        {report && (
          <pre className="m-0 text-[11px] font-mono bg-black/40 rounded p-3 overflow-x-auto max-h-56">{JSON.stringify({ status: report.status, checks: report.checks, metrics: report.metrics, fatalError: report.fatalError, consoleErrors: (report.consoleErrors || []).slice(0, 8), httpFailures: (report.httpFailures || []).slice(0, 8) }, null, 2)}</pre>
        )}
        {images.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {images.map(img => (
              <div key={img.name} className="space-y-1">
                <p className="m-0 text-[11px] text-gray-400">{img.name}</p>
                <img src={img.url} alt={`Verification screenshot ${img.name}`} className="w-full rounded border border-white/10" />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function BuildMetaEditor({ gameId, candidateId = null, label = '', notes = '', onSaved, registerSaver }) {
  const [open, setOpen] = useState(false);
  const [labelDraft, setLabelDraft] = useState(label || '');
  const [notesDraft, setNotesDraft] = useState(notes || '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const dirtyRef = useRef(false);
  const flushRef = useRef(null);

  const toggle = () => {
    dirtyRef.current = false;
    setLabelDraft(label || '');
    setNotesDraft(notes || '');
    setErr('');
    setOpen(v => !v);
  };

  const doSave = async () => {
    if (busy) return false;
    setBusy(true);
    setErr('');
    try {
      await api.patch(`/library/${gameId}/build-meta`, { candidateId, label: labelDraft.trim() || null, notes: notesDraft.trim() || null });
      dirtyRef.current = false;
      setOpen(false);
      await onSaved?.();
      return true;
    } catch (e) {
      setErr(e.message || 'Could not save label or notes.');
      return false;
    } finally {
      setBusy(false);
    }
  };

  flushRef.current = () => (!open || !dirtyRef.current ? Promise.resolve(true) : doSave());

  useEffect(() => {
    if (typeof registerSaver !== 'function' || !candidateId) return undefined;
    const flush = () => flushRef.current?.() ?? Promise.resolve(true);
    registerSaver(candidateId, flush);
    return () => registerSaver(candidateId, null);
  }, [registerSaver, candidateId]);

  const save = async () => { await doSave(); };

  const preview = label
    ? `🏷 ${label}${notes ? ` · ${notes.slice(0, 90)}${notes.length > 90 ? '…' : ''}` : ''}`
    : (notes ? `📝 ${notes.slice(0, 110)}${notes.length > 110 ? '…' : ''}` : '+ Add label / notes');

  return (
    <div className="mt-1.5 text-xs" data-testid="build-meta-editor">
      {!open ? (
        <button type="button" onClick={toggle} data-testid="build-meta-toggle" className="max-w-full truncate text-left text-[11px] text-gray-500 dark:text-gray-400 hover:text-blue-600 dark:hover:text-blue-300">
          {preview}
        </button>
      ) : (
        <div className="rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-2 space-y-1.5">
          <input
            type="text"
            value={labelDraft}
            maxLength={120}
            onChange={(e) => { dirtyRef.current = true; setLabelDraft(e.target.value); }}
            placeholder="Build label (e.g. 7.4.11 baseline, no patches)"
            data-testid="build-meta-label-input"
            className="w-full px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-xs text-gray-900 dark:text-white placeholder-gray-400"
          />
          <textarea
            rows={2}
            value={notesDraft}
            maxLength={4000}
            onChange={(e) => { dirtyRef.current = true; setNotesDraft(e.target.value); }}
            placeholder="Notes, limitations, why it failed or what was tried… (kept even after build files are removed)"
            data-testid="build-meta-notes-input"
            className="w-full px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-xs text-gray-900 dark:text-white placeholder-gray-400"
          />
          <div className="flex items-center justify-end gap-2">
            {err && <span className="mr-auto text-[11px] text-red-500">{err}</span>}
            <button type="button" onClick={() => { dirtyRef.current = false; setOpen(false); }} disabled={busy} className="px-2 py-1 text-[11px] text-gray-500 hover:text-gray-800 dark:hover:text-gray-200">Cancel</button>
            <button type="button" onClick={save} disabled={busy} data-testid="build-meta-save" className="px-2.5 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white text-[11px] font-medium disabled:opacity-50">
              {busy ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Admin web-build manager in GameDetailModal.
 *
 * Shows every retained web build as a wide stacked card: active build first,
 * then all other builds on disk. Each card states clearly which SDK built it,
 * links to its own build log, and can be used for Web play, test-played, or
 * individually destroyed. Changing Gallery launch mode never deletes them.
 */
export default function BuildStatusSection({ game, compression, onClose, onRefresh, onRebuild }) {
  const navigate = useNavigate();
  const bd = game?.buildDetails || null;
  const artifactState = game?.webArtifactState || (game?.buildStatus === 'built' ? 'present' : 'none');
  const artifactPresent = hasPresentWebArtifact(game);
  const activeJob = game?.activeBuildJob || null;
  const lastJobBadge = getBuildStatusBadge(game?.buildStatus);

  const [sizeInfo, setSizeInfo] = useState(null);
  const [sizeLoading, setSizeLoading] = useState(false);
  const [dialog, setDialog] = useState(null); // { kind, candidate?, build? }
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [zipBusy, setZipBusy] = useState(false);
  const [zipError, setZipError] = useState('');
  const [evidenceTarget, setEvidenceTarget] = useState(null);
  const candidateSaversRef = useRef(new Map());
  const registerCandidateSaver = useCallback((cid, fn) => {
    if (!cid) return;
    if (fn) candidateSaversRef.current.set(cid, fn);
    else candidateSaversRef.current.delete(cid);
  }, []);
  const zipInputRef = useRef(null);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const hasActiveCandidateWork = (game?.candidates || []).some(c =>
    ['queued', 'building'].includes(c.buildStatus) || ['running', 'queued'].includes(c.playwrightStatus));
  useEffect(() => {
    if (!hasActiveCandidateWork) return undefined;
    const timer = setTimeout(() => { onRefreshRef.current?.(); }, 5000);
    return () => clearTimeout(timer);
  }, [hasActiveCandidateWork, game?.candidates]);

  const loadSize = useCallback(async () => {
    if (!game?.id) return;
    setSizeLoading(true);
    try {
      const info = await api.get(`/library/${game.id}/build-artifact-size`);
      setSizeInfo(info);
    } catch { /* keep previous */ }
    finally { setSizeLoading(false); }
  }, [game?.id]);

  useEffect(() => { loadSize(); }, [loadSize, artifactState, game?.builtAt]);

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

  const openDialog = (kind, build = null) => {
    setReason('');
    setActionError('');
    setDialog({ kind, build });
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
        await api.post(`/library/${game.id}/candidates/${dialog.build.candidateId}/promote`);
      } else if (dialog.kind === 'destroy-candidate') {
        await api.delete(`/library/${game.id}/candidates/${dialog.build.candidateId}`, { reason: reason.trim() || undefined });
      }
      setDialog(null);
      await refreshAll();
    } catch (err) {
      setActionError(err.message || 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyCandidate = async (candidateId) => {
    try {
      setActionError('');
      await api.post(`/library/${game.id}/candidates/${candidateId}/verify`);
      await onRefresh?.();
    } catch (err) {
      setActionError(err.message || 'Could not start verification.');
    }
  };

  const handleVerdictChange = async (candidateId, verdict) => {
    try {
      await api.post(`/library/${game.id}/candidates/${candidateId}/verdict`, { verdict });
      await onRefresh?.();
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

  const builds = collectWebBuilds(game);
  const otherBuilds = builds.filter(b => !b.isActive);
  const mpScreen = game?.monkeypatchScreen || null;
  const mpBlocked = monkeypatchBlocksAuto(mpScreen);
  const patchChanged = Number(game?.builtPatchRevision || 0) !== Number(game?.patchRevision || 0) && artifactPresent;

  return (
    <section
      className="mb-5 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900/60 px-4 py-3"
      data-testid="build-status-section"
      aria-label="Build status"
    >
      {/* Header & global build actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2.5">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 m-0">Web builds on disk</h3>
          <span className={`px-2.5 py-0.5 rounded-full text-xs font-medium ${artifactPresent ? 'bg-blue-600 text-white' : lastJobBadge.colorClass}`} data-testid="build-status-result-badge">
            {artifactPresent ? '1 active for Web play' : lastJobBadge.label}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onRebuild && (
            <button
              type="button"
              onClick={onRebuild}
              disabled={['queued', 'building'].includes(game?.buildStatus)}
              data-testid="build-status-rebuild"
              className="px-3 py-1.5 rounded-md text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50"
            >
              {artifactPresent ? 'Rebuild web…' : 'Build web…'}
            </button>
          )}
          <input ref={zipInputRef} type="file" accept=".zip" className="hidden" data-testid="zip-import-input" onChange={handleZipSelected} />
          <button
            type="button"
            onClick={() => zipInputRef.current?.click()}
            disabled={zipBusy}
            data-testid="artifact-action-zip"
            className="px-3 py-1.5 rounded-md text-xs font-medium bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-800 dark:text-gray-100 disabled:opacity-50"
          >
            {zipBusy ? 'Importing ZIP…' : 'Import prebuilt web ZIP'}
          </button>
        </div>
      </div>

      {mpScreen && (mpBlocked || mpScreen.level === 'review') && (
        <div className={`mb-3 rounded-lg border px-3 py-2 text-xs space-y-1.5 ${mpBlocked ? 'border-amber-500/35 bg-amber-500/10' : 'border-indigo-500/25 bg-indigo-500/5'}`} data-testid="monkeypatch-screen-banner">
          <div className="flex flex-wrap items-center gap-2">
            {mpScreen.nativeOnly && <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-600 text-white" data-testid="monkeypatch-native-badge">Native-only indicators detected (native plugins / OS APIs)</span>}
            {mpScreen.highRisk && <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-red-600 text-white" data-testid="monkeypatch-highrisk-badge">Engine monkeypatch detected</span>}
            {!mpBlocked && mpScreen.level === 'review' && <span className="text-indigo-700 dark:text-indigo-300 text-[11px] font-medium">Static review notes: custom statement / displayable hooks</span>}
          </div>
          {mpBlocked ? (
            <p className="m-0 text-[11px] text-amber-800 dark:text-amber-200">
              Static screening blocks auto-promotion to Web. Build candidates to test on a lane, inspect Playwright evidence, then promote manually if compatible. Screening flags risk patterns, not proof of incompatibility.
            </p>
          ) : (
            <p className="m-0 text-[11px] text-gray-600 dark:text-gray-300">Review-level hooks (such as custom Ren'Py statements) are allowed to auto-promote when Playwright verification passes.</p>
          )}
          {mpScreen.statementNames?.length > 0 && (
            <p className="m-0 text-[11px] text-gray-600 dark:text-gray-300">Custom statements: <span className="font-mono">{mpScreen.statementNames.join(', ')}</span></p>
          )}
          {mpBlocked && mpScreen.topFindings?.length > 0 && (
            <ul className="m-0 p-0 list-none space-y-0.5 text-[11px] font-mono text-gray-700 dark:text-gray-300" data-testid="monkeypatch-findings-list">
              {mpScreen.topFindings.slice(0, 5).map((f, i) => (
                <li key={i}>{f.ruleId}: {f.symbol} ({f.file}:{f.line})</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Active build card */}
      <div
        className={`rounded-lg border p-3.5 ${artifactPresent ? 'border-blue-500/40 bg-blue-500/5' : 'border-gray-200 dark:border-gray-700 bg-gray-50/60 dark:bg-gray-800/30'}`}
        data-testid="active-web-build-card"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-gray-900 dark:text-white">
                {artifactPresent
                  ? (game?.buildSource === 'prebuilt-zip' ? 'Prebuilt web ZIP (SDK not recorded)' : `Built with SDK ${game.activeWebHostSdkVersion || game.builtSdkTarget || 'unknown'}`)
                  : 'No active web build on disk'}
              </span>
              {artifactPresent && game?.activeWebPlaywrightStatus && game.activeWebPlaywrightStatus !== 'not-run' && (
                <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${playwrightStateBadge(game.activeWebPlaywrightStatus).className}`} data-testid="active-playwright-badge" data-status={game.activeWebPlaywrightStatus}>
                  {playwrightStateBadge(game.activeWebPlaywrightStatus).label}
                </span>
              )}
              <span
                className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${artifactPresent ? 'bg-blue-600 text-white' : 'bg-gray-500 text-white'}`}
                data-testid="active-web-artifact-state"
                data-state={artifactPresent ? 'present' : artifactState}
              >
                {artifactPresent ? 'Active for Web play' : (ARTIFACT_STATE_LABELS[artifactState] || 'No active web build')}
              </span>
              {game?.activeWebLane && (
                <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${laneBadgeInfo(game.activeWebLane).className}`} data-testid="active-web-lane-badge">
                  {laneBadgeInfo(game.activeWebLane).label}
                </span>
              )}
            </div>
            {artifactPresent ? (
              <p className="m-0 text-xs text-gray-600 dark:text-gray-300">
                Built {formatDateTime(game.builtAt)}
                {' · '}<span data-testid="active-web-artifact-size">{sizeLoading && !sizeInfo ? 'Measuring…' : sizeInfo ? formatBytes(sizeInfo.bytes) : '—'}</span>
                <button type="button" onClick={loadSize} className="ml-1 text-blue-600 dark:text-blue-400 hover:underline" title="Refresh measured size">↻</button>
                {' · '}Patches: {game.builtPatchRevision === -1 ? 'built without patches' : `rev ${game.builtPatchRevision ?? 0} / rev ${game.patchRevision ?? 0} current`}{patchChanged ? ' (changed)' : ''}
              </p>
            ) : (
              <p className="m-0 text-xs text-gray-500 dark:text-gray-400">
                {game?.webArtifactReason ? `Reason: ${game.webArtifactReason}` : 'Use another build below for Web play, or start a rebuild.'}
                {game?.webArtifactFreedBytes != null ? ` · previously reclaimed ${formatBytes(game.webArtifactFreedBytes)}` : ''}
                <span className="hidden" data-testid="active-web-artifact-size">0 B</span>
              </p>
            )}
            {artifactPresent && (
              <p className="m-0 text-[11px] text-gray-500 dark:text-gray-400">
                {compressionText}{game.activeWebOfflineSupported === false ? ' · Online-only build (offline caching disabled)' : ''}
              </p>
            )}
            <BuildMetaEditor
              gameId={game.id}
              candidateId={null}
              label={game.webBuildLabel || ''}
              notes={game.webBuildNotes || ''}
              onSaved={onRefresh}
            />
          </div>

          {/* Job & actions */}
          <div className="flex flex-wrap items-center gap-2">
            {artifactPresent && (
              <>
                <button
                  type="button"
                  onClick={() => { onClose?.(); navigate(`/play/${game.id}`); }}
                  className="px-3 py-1.5 rounded-md text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white"
                >
                  ▶ Play
                </button>

                <button
                  type="button"
                  onClick={() => openDialog('remove')}
                  data-testid="artifact-action-remove"
                  className="px-2.5 py-1.5 rounded-md text-xs font-medium bg-red-600/10 text-red-700 dark:text-red-300 hover:bg-red-600/20"
                >
                  Remove build files
                </button>
                <button
                  type="button"
                  onClick={() => openDialog('abandon')}
                  data-testid="artifact-action-abandon"
                  className="px-2.5 py-1.5 rounded-md text-xs font-medium bg-amber-600/15 text-amber-800 dark:text-amber-300 hover:bg-amber-600/25"
                >
                  Abandon web build
                </button>
              </>
            )}
            {activeJob?.id && (
              <Link to={`/build-log/${activeJob.id}`} data-testid="active-build-log-link" className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline px-1.5 py-1.5">
                View build log{activeJob.status === 'failed' ? ' (failed job)' : ''}
              </Link>
            )}
          </div>
        </div>

        {/* Active build's own build job result — never an unrelated older job */}
        {activeJob && (
          <p className="mt-2 mb-0 text-[11px] text-gray-500 dark:text-gray-400">
            Build job for these files: <span className="font-medium text-gray-700 dark:text-gray-300">{activeJob.status}</span>
            {activeJob.completedAt ? ` · finished ${formatDateTime(activeJob.completedAt)}` : ''}
            {' · duration '}{formatDuration(activeJob.startedAt, activeJob.completedAt)}
          </p>
        )}
        {artifactPresent && (game?.activeWebPlaywrightSummary || game?.activeWebPluginSummary || game?.activeWebPatches) && (
          <div className="mt-2 w-full space-y-1.5">
            <PluginSummaryBlock plugins={game.activeWebPluginSummary} patches={game.activeWebPatches} />
            {(game.activeWebNormalizerSummary?.totalRewrites != null || game.activeWebVideoExternalizedCount != null) && (
              <p className="m-0 text-[11px] text-gray-500 dark:text-gray-400" data-testid="active-normalizer-video-summary">
                {game.activeWebNormalizerSummary?.totalRewrites != null ? `Normalizer: ${game.activeWebNormalizerSummary.totalRewrites} rewrites` : ''}
                {game.activeWebNormalizerSummary?.totalRewrites != null && game.activeWebVideoExternalizedCount != null ? ' · ' : ''}
                {game.activeWebVideoExternalizedCount != null ? `${game.activeWebVideoExternalizedCount} externalized videos` : ''}
              </p>
            )}
            <VerificationDetailsBlock
              b={{ playwrightSummary: game.activeWebPlaywrightSummary }}
              onEvidence={() => setEvidenceTarget({
                evidenceCandidateId: game.activeWebEvidenceCandidateId,
                playwrightSummary: game.activeWebPlaywrightSummary,
                label: game.webBuildLabel || null,
                sdkLabel: `SDK ${game.activeWebHostSdkVersion || game.builtSdkTarget || 'active'}`,
              })}
              testIdPrefix="active"
            />
          </div>
        )}
        {artifactPresent && activeJob?.status === 'failed' && activeJob.error && (
          <div className="mt-2 rounded-md bg-red-500/10 border border-red-500/30 px-2.5 py-1.5 text-[11px] text-red-700 dark:text-red-300 font-mono whitespace-pre-wrap break-words max-h-24 overflow-y-auto" data-testid="build-status-error">
            {String(activeJob.error).slice(0, 800)}
          </div>
        )}
        {!artifactPresent && bd?.error && (
          <div className="mt-2 rounded-md bg-red-500/10 border border-red-500/30 px-2.5 py-1.5 text-[11px] text-red-700 dark:text-red-300 font-mono whitespace-pre-wrap break-words max-h-24 overflow-y-auto" data-testid="build-status-error">
            {String(bd.error).slice(0, 800)}
          </div>
        )}
      </div>

      {game?.buildStatus === 'failed' && game?.launchMode === 'native' && (
        <p className="mt-2 mb-0 text-[11px] text-amber-700 dark:text-amber-300" data-testid="build-failed-native-note">
          Latest web build job failed — production is Native-only; Gallery is unaffected.
        </p>
      )}

      {actionError && <p role="alert" className="mt-2 mb-0 text-xs text-red-600 dark:text-red-400">{actionError}</p>}
      {zipError && <p role="alert" className="mt-2 mb-0 text-xs text-red-600 dark:text-red-400 break-words" data-testid="zip-import-error">{zipError}</p>}

      {/* Other retained builds — wide stacked cards */}
      <div className="mt-4" data-testid="candidates-list">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <h4 className="text-xs font-semibold text-gray-700 dark:text-gray-200 m-0">Other builds retained ({otherBuilds.length})</h4>
          <span className="text-[11px] text-gray-500 dark:text-gray-400">Each is independent — promote any of them or destroy it on its own</span>
        </div>
        {otherBuilds.length === 0 ? (
          <p className="m-0 rounded-md border border-dashed border-gray-200 dark:border-gray-700 p-3 text-[11px] text-gray-500 dark:text-gray-400">
            No other builds yet. In Build Options choose <strong>Candidate slot</strong>, or change the SDK target (Auto), to build alongside the current one instead of replacing it.
          </p>
        ) : (
          <ul className="space-y-3 m-0 p-0 list-none" data-testid="other-builds-list">
            {otherBuilds.map((b) => {
              const v = VERDICT_LABELS[b.verdict] || VERDICT_LABELS.untested;
              const laneInfo = laneBadgeInfo(b.lane);
              const buildBadge = buildStateBadge(b.buildStatus);
              const pwBadge = playwrightStateBadge(b.playwrightStatus);
              const state = candidateActionState(b);
              return (
                <li
                  key={b.candidateId}
                  data-candidate-id={b.candidateId}
                  className="candidate-row rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-800/40 p-3.5 w-full"
                >
                  <div className="space-y-3 w-full">
                    <div className="w-full space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-gray-900 dark:text-white">Built with {b.sdkLabel}</span>
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${laneInfo.className}`} data-testid="candidate-lane-badge">{laneInfo.label}</span>
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${buildBadge.className}`}>{buildBadge.label}</span>
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${pwBadge.className}`} data-testid="candidate-playwright-badge" data-status={b.playwrightStatus}>{pwBadge.label}</span>
                        {b.label && <span className="px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-[11px] font-medium">{b.label}</span>}
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${v.className}`}>{v.label}</span>
                      </div>
                      <p className="m-0 text-xs text-gray-600 dark:text-gray-300">
                        Lane: {b.lane || 'auto / policy'}
                        {b.sdkTarget && b.hostSdkVersion && b.sdkTarget !== b.hostSdkVersion ? ` · target release ${b.sdkTarget}` : ''}
                        {b.builtAt ? ` · built ${formatDateTime(b.builtAt)}` : (b.createdAt ? ` · queued ${formatDateTime(b.createdAt)}` : '')}
                        {' · '}{formatBytes(b.sizeBytes)}
                        {b.patchRevision != null ? ` · patches rev ${b.patchRevision}` : ''}
                      </p>
                      <p className="m-0 text-[11px] text-gray-500 dark:text-gray-400">
                        {b.normalizerSummary?.totalRewrites != null ? `Normalizer: ${b.normalizerSummary.totalRewrites} rewrites` : ''}
                        {b.normalizerSummary?.totalRewrites != null && b.videoExternalizedCount != null ? ' · ' : ''}
                        {b.videoExternalizedCount != null ? `${b.videoExternalizedCount} externalized videos` : ''}
                        {b.offlineSupported === false ? ' · Online-only build (no offline cache)' : ''}
                      </p>
                      {b.saveDomain && (
                        <p className="m-0 text-[11px] text-gray-500 dark:text-gray-400">
                          Candidate saves isolated from production (domain <span className="font-mono">{b.saveDomain}</span>); saves do not carry over on promotion.
                        </p>
                      )}
                      {b.buildStatus === 'failed' && (b.failureSummary?.primaryError || b.failureSummary?.stage) && (
                        <div className="mt-1.5 rounded-md bg-red-500/10 border border-red-500/30 px-2.5 py-1.5 text-[11px] text-red-700 dark:text-red-300 font-mono whitespace-pre-wrap break-words max-h-24 overflow-y-auto" data-testid="candidate-failure-summary">
                          {b.failureSummary.stage ? `[${b.failureSummary.stage}] ` : ''}{b.failureSummary.primaryError || ''}
                        </div>
                      )}
                      <PluginSummaryBlock plugins={b.pluginSummary} patches={b.patches} />
                      <VerificationDetailsBlock b={b} onEvidence={() => setEvidenceTarget(b)} testIdPrefix="candidate" />
                      <p className="m-0 text-[11px] font-mono text-gray-400 dark:text-gray-500 break-all">{b.webBuildPath}</p>
                      <BuildMetaEditor
                        gameId={game.id}
                        candidateId={b.candidateId}
                        label={b.label || ''}
                        notes={b.notes || ''}
                        onSaved={onRefresh}
                        registerSaver={registerCandidateSaver}
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-gray-200/70 dark:border-gray-700/60">
                      <label className="flex items-center gap-1 text-[11px] text-gray-500 dark:text-gray-400 mr-1">
                        Verdict
                        <select
                          value={b.verdict}
                          data-testid="candidate-verdict-select"
                          onChange={(e) => handleVerdictChange(b.candidateId, e.target.value)}
                          className="px-1.5 py-1 rounded bg-white dark:bg-gray-900 border border-gray-300 dark:border-gray-600 text-xs text-gray-900 dark:text-white"
                        >
                          {Object.entries(VERDICT_LABELS).map(([val, o]) => <option key={val} value={val}>{o.label}</option>)}
                        </select>
                      </label>
                      {b.jobId && (
                        <Link to={`/build-log/${b.jobId}`} className="px-2.5 py-1.5 rounded-md text-xs font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-500/10">
                          View build log
                        </Link>
                      )}
                      <button
                        type="button"
                        disabled={!state.canTestPlay}
                        onClick={() => { if (!state.canTestPlay) return; onClose?.(); navigate(`/play/${game.id}?candidate=${b.candidateId}`); }}
                        data-testid="candidate-test-play"
                        title={state.canTestPlay ? 'Saves made here do not carry over on promotion. Test in an isolated candidate save sandbox.' : 'Test Play is available once candidate build files are staged.'}
                        className="px-3 py-1.5 rounded-md text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-40 disabled:hover:bg-blue-600"
                      >
                        Test Play
                      </button>
                      <button
                        type="button"
                        disabled={!state.canVerify}
                        onClick={() => handleVerifyCandidate(b.candidateId)}
                        data-testid="candidate-verify"
                        title="Run Playwright browser smoke verification on this candidate build"
                        className="px-2.5 py-1.5 rounded-md text-xs font-medium bg-purple-600/15 text-purple-700 dark:text-purple-200 hover:bg-purple-600/25 disabled:opacity-40"
                      >
                        {state.verifyRunning ? 'Verifying…' : 'Re-run verify'}
                      </button>
                      <button
                        type="button"
                        disabled={!state.canPromote}
                        onClick={async () => {
                          // Flush any unsaved notes/label draft first so promoting never discards typed notes.
                          const flush = candidateSaversRef.current.get(b.candidateId);
                          if (flush) {
                            const ok = await flush();
                            if (!ok) return;
                          }
                          openDialog('promote', b);
                        }}
                        data-testid="candidate-promote"
                        title={state.canPromote ? (state.promoteNeedsWarning ? 'Promote manually despite unpassed verification' : 'Promote verified candidate to active Web play') : 'Promote is disabled until build succeeds and verification finishes.'}
                        className="px-3 py-1.5 rounded-md text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-40 disabled:hover:bg-emerald-600"
                      >
                        Use for Web play
                      </button>
                      <button
                        type="button"
                        disabled={!state.canRemove}
                        onClick={() => openDialog('destroy-candidate', b)}
                        data-testid="candidate-delete"
                        title="Deletes build files and isolated candidate sandbox saves from disk. Label, verdict, notes, reason, and build log record are kept under Build history."
                        className="px-3 py-1.5 rounded-md text-xs font-medium bg-red-600/10 text-red-700 dark:text-red-300 hover:bg-red-600/20 disabled:opacity-40"
                      >
                        Remove files
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Collapsed lab-notebook history: failed attempts + removed files with records kept */}
      <details className="mt-3 rounded-md border border-gray-200 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-800/30" data-testid="build-history-drawer">
        <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-gray-600 dark:text-gray-300 select-none">
          Build history ({(game.failedBuilds?.length || 0) + (game.retiredBuilds?.length || 0) + (game.artifactEvents || []).filter(e => e.action === 'removed' || e.action === 'abandoned').length})
          {' '}— {(game.failedBuilds?.length || 0)} failed · {(game.retiredBuilds?.length || 0) + (game.artifactEvents || []).filter(e => e.action === 'removed' || e.action === 'abandoned').length} removed (records &amp; logs kept)
        </summary>
        <div className="px-3 pb-3 pt-1 space-y-3">
          {(game.failedBuilds || []).length > 0 && (
            <div>
              <h5 className="m-0 mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-red-700 dark:text-red-300">Failed build attempts (no files produced or replaced)</h5>
              <ul className="space-y-2 m-0 p-0 list-none" data-testid="failed-builds-list">
                {game.failedBuilds.map(f => (
                  <li key={f.id} data-testid="failed-build-item" className="rounded border border-red-500/25 bg-red-500/5 px-2.5 py-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-red-600 text-white">Failed</span>
                        <span className="font-medium text-gray-800 dark:text-gray-100">SDK {f.sdkTarget || 'unknown'}</span>
                        {f.label && <span className="text-indigo-600 dark:text-indigo-300 font-medium">[{f.label}]</span>}
                        <span className="text-gray-500">{f.slot === 'candidate' ? 'candidate slot' : 'active slot'} · {formatDateTime(f.completedAt || f.createdAt)}</span>
                      </div>
                      <Link to={`/build-log/${f.jobId}`} className="text-blue-600 dark:text-blue-400 hover:underline">View build log</Link>
                    </div>
                    {f.error && <p className="m-0 mt-1 text-[11px] font-mono text-red-700 dark:text-red-300 whitespace-pre-wrap break-words max-h-16 overflow-y-auto">{String(f.error).slice(0, 600)}</p>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {(game.retiredBuilds || []).length > 0 && (
            <div>
              <h5 className="m-0 mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Removed builds (files deleted, record kept)</h5>
            <ul className="space-y-2 m-0 p-0 list-none">
              {game.retiredBuilds.map(r => (
                <li key={r.id} data-testid="retired-build-item" className="rounded border border-gray-200 dark:border-gray-700 px-2.5 py-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <span className="font-medium text-gray-800 dark:text-gray-100">SDK {r.sdkTarget || 'unknown'}</span>
                      {r.label && <span className="ml-2 text-indigo-600 dark:text-indigo-300 font-medium">[{r.label}]</span>}
                      <span className="ml-2 text-gray-500">built {formatDateTime(r.builtAt)} · removed {formatDateTime(r.removedAt)}</span>
                    </div>
                    {r.jobId && <Link to={`/build-log/${r.jobId}`} className="text-blue-600 dark:text-blue-400 hover:underline">View build log</Link>}
                  </div>
                  <p className="m-0 mt-1 text-[11px] text-gray-600 dark:text-gray-300">
                    {r.removedReason ? `Removal reason: ${r.removedReason}` : 'No removal reason recorded.'}
                  </p>
                  <BuildMetaEditor
                    gameId={game.id}
                    candidateId={r.id}
                    label={r.label || ''}
                    notes={r.notes || ''}
                    onSaved={onRefresh}
                  />
                </li>
              ))}
            </ul>
            </div>
          )}
          {(game.promotedBuilds || []).length > 0 && (
            <div>
              <h5 className="m-0 mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">Promoted build records (notes &amp; evidence kept)</h5>
              <ul className="space-y-2 m-0 p-0 list-none" data-testid="promoted-builds-list">
                {game.promotedBuilds.map(r => (
                  <li key={r.id} data-testid="promoted-build-item" className="rounded border border-emerald-500/25 bg-emerald-500/5 px-2.5 py-2 text-xs space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-gray-800 dark:text-gray-100">SDK {r.hostSdkVersion || r.sdkTarget || 'unknown'}</span>
                        {r.label && <span className="text-indigo-600 dark:text-indigo-300 font-medium">[{r.label}]</span>}
                        <span className="text-gray-500">promoted {formatDateTime(r.promotedAt || r.builtAt)}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {(r.playwrightSummary || r.playwrightStatus) && (
                          <button
                            type="button"
                            onClick={() => setEvidenceTarget({
                              evidenceCandidateId: r.id,
                              playwrightSummary: r.playwrightSummary,
                              label: r.label || null,
                              sdkLabel: `SDK ${r.hostSdkVersion || r.sdkTarget || 'active'}`,
                            })}
                            className="px-2 py-1 rounded bg-indigo-600/15 text-indigo-700 dark:text-indigo-200 hover:bg-indigo-600/25 font-medium"
                          >
                            View evidence
                          </button>
                        )}
                        {r.jobId && <Link to={`/build-log/${r.jobId}`} className="text-blue-600 dark:text-blue-400 hover:underline">View build log</Link>}
                      </div>
                    </div>
                    {r.notes && <p className="m-0 text-xs text-gray-700 dark:text-gray-200 whitespace-pre-wrap break-words">{r.notes}</p>}
                    <BuildMetaEditor
                      gameId={game.id}
                      candidateId={r.id}
                      label={r.label || ''}
                      notes={r.notes || ''}
                      onSaved={onRefresh}
                      registerSaver={registerCandidateSaver}
                    />
                  </li>
                ))}
              </ul>
            </div>
          )}
          {(game.artifactEvents || []).filter(e => e.action === 'removed' || e.action === 'abandoned').length > 0 && (
            <ul className="space-y-1.5 m-0 p-0 list-none text-[11px] text-gray-600 dark:text-gray-300">
              {(game.artifactEvents || []).filter(e => e.action === 'removed' || e.action === 'abandoned').map(e => (
                <li key={e.id} data-testid="active-removal-event" className="rounded border border-gray-200/70 dark:border-gray-700/60 px-2.5 py-1.5">
                  <span className="font-medium">{e.action === 'abandoned' ? 'Abandoned' : 'Removed'} active web files</span>
                  {' · '}SDK {e.previousSdkTarget || 'unknown'}{' · '}{formatDateTime(e.createdAt)}
                  {e.reason ? ` — ${e.reason}` : ''}
                </li>
              ))}
            </ul>
          )}
          {!(game.failedBuilds?.length) && !(game.retiredBuilds?.length) && !(game.promotedBuilds?.length) && !(game.artifactEvents || []).some(e => e.action === 'removed' || e.action === 'abandoned') && (
            <p className="m-0 text-[11px] text-gray-500 dark:text-gray-400">No failed or removed builds yet. Failed build logs and removed build records (labels, notes, verdicts, reasons) are kept here.</p>
          )}
        </div>
      </details>

      <p className="mt-3 mb-0 text-[11px] text-gray-500 dark:text-gray-400">
        Gallery launch mode below decides whether Gallery uses Web (the <strong>Active for Web play</strong> build above) or Native. Switching modes never deletes these builds. Removing build files deletes files only — records, labels, notes, verdicts, and logs stay under Build history.
      </p>

      {dialog && (
        <ReasonConfirmDialog
          title={dialog.kind === 'remove' ? 'Remove active web build files?'
            : dialog.kind === 'abandon' ? 'Abandon active web build?'
              : dialog.kind === 'promote' ? `Use ${dialog.build.sdkLabel} build for Web play?`
                : `Remove ${dialog.build.sdkLabel} build files?`}
          message={dialog.kind === 'remove'
            ? 'Deletes only the active web build files from disk. Build history, logs, and all other builds on disk are kept. Gallery web play stops until another build is set active or rebuilt.'
            : dialog.kind === 'abandon'
              ? 'Removes the active web build files and records this web build as abandoned. Other retained builds are unaffected.'
              : dialog.kind === 'promote'
                ? `${mpBlocked ? '⚠ Static monkeypatch/native-only screening flagged this game — promote manually only after testing. ' : ''}${dialog.build.playwrightStatus !== 'passed' ? `⚠ Browser verification is ${dialog.build.playwrightStatus === 'failed' ? 'FAILED' : (dialog.build.playwrightStatus || 'not run').toUpperCase()} — promote anyway? ` : ''}Makes this build (${formatDateTime(dialog.build.builtAt)}) the active web build. The previous active build moves into this slot, so you can switch back at any time. Gallery launch mode is unchanged.`
                : `Deletes this build's files and its isolated candidate sandbox saves from disk (${bLabel(dialog.build)}). Its label, SDK target, verdict, notes, removal reason, and build log link are kept under Build history.`}
          reason={reason}
          onReasonChange={dialog.kind === 'remove' || dialog.kind === 'abandon' || dialog.kind === 'destroy-candidate' ? setReason : undefined}
          confirmLabel={dialog.kind === 'remove' ? 'Remove files' : dialog.kind === 'abandon' ? 'Mark abandoned' : dialog.kind === 'promote' ? 'Use for Web play' : 'Remove files (keep record)'}
          danger={dialog.kind !== 'promote'}
          busy={busy}
          onConfirm={runDialogAction}
          onCancel={() => setDialog(null)}
        />
      )}
      {evidenceTarget && (
        <CandidateEvidenceModal gameId={game.id} candidate={evidenceTarget} onClose={() => setEvidenceTarget(null)} />
      )}
    </section>
  );
}

function bLabel(b) {
  return `${b.sdkLabel}, built ${formatDateTime(b.builtAt)}`;
}
