import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../hooks/useApi';
import { mergeReferenceGames, normalizeReferences, sdkPruneWarnings } from '../lib/sdkReferences';

function formatSize(bytes) {
  if (!bytes) return '0 B';
  const unit = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** unit).toFixed(unit ? 1 : 0)} ${['B', 'KB', 'MB', 'GB'][unit]}`;
}

export default function SdkCache() {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [confirmRelease, setConfirmRelease] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [support, setSupport] = useState({ web: false, native: false, archives: {} });
  const [supportFiles, setSupportFiles] = useState({ web: null, native: null });
  const [uploadingSupport, setUploadingSupport] = useState(null);
  const [uploadRevision, setUploadRevision] = useState(0);
  const [notice, setNotice] = useState('');

  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    api.get('/sdk', { signal: controller.signal })
      .then(result => {
        if (!active) return;
        setItems(result.items || []);
        setSupport(result.support || { web: false, native: false, archives: {} });
        setError('');
      })
      .catch(reason => {
        if (active && reason.name !== 'AbortError') setError(reason.message || 'SDK cache could not be loaded.');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; controller.abort(); };
  }, [revision]);

  useEffect(() => {
    if (!items.some(item => item.jobId)) return undefined;
    const timer = setTimeout(refresh, 2000);
    return () => clearTimeout(timer);
  }, [items, refresh]);

  async function remove(release) {
    setRemoving(release);
    setError('');
    try {
      await api.delete(`/sdk/${release}`);
      setConfirmRelease(null);
      refresh();
    } catch (reason) {
      setError(reason.message || 'Cached SDK could not be removed.');
    } finally {
      setRemoving(null);
    }
  }

  async function uploadSupport(kind) {
    const file = supportFiles[kind];
    if (!file) return;
    setUploadingSupport(kind);
    setError('');
    setNotice('');
    try {
      const formData = new FormData();
      formData.append('file', file);
      await api.upload(`/sdk/support/${kind}`, formData);
      setSupportFiles(current => ({ ...current, [kind]: null }));
      setUploadRevision(value => value + 1);
      setNotice(`${kind === 'web' ? 'Web' : 'Native'} Live2D support installed for the configured SDK and all cached releases. It will be reapplied automatically on future deployments.`);
      refresh();
    } catch (reason) {
      setError(reason.message || 'Live2D support could not be installed.');
    } finally {
      setUploadingSupport(null);
    }
  }

  const total = items.reduce((sum, item) => sum + (item.sizeBytes || 0), 0);
  return (
    <section className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4 sm:p-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Ren’Py SDK cache</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1 max-w-2xl">
            Lane builds use pinned host SDKs cached in <code className="font-mono text-xs">.vnm-sdk-versions</code> (py3-modern host pin and py2-pyapp 7.6.3); non-lane policy builds match each game’s major.minor.patch target release. The fourth build number does not select a separate download.
          </p>
        </div>
        <button className="min-h-[44px] px-3 py-2 rounded-lg bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 text-sm" onClick={refresh} disabled={loading || Boolean(removing)}>
          Refresh SDKs
        </button>
      </div>
      <p className="text-sm text-gray-500 dark:text-gray-400">
        {items.length} cached {items.length === 1 ? 'release' : 'releases'} · {formatSize(total)} on disk. Downloads appear as dedicated jobs.
      </p>
      <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/30 p-4 space-y-4">
        <div>
          <h3 className="font-medium">Live2D support for all SDK versions</h3>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Upload the official Live2D zip once. VNoctis stores it on the persistent SDK volume, applies it immediately to every cached release, and reapplies it after container recreation. No shell extraction or re-download is needed.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className={`rounded-full px-2.5 py-1 ${support.web ? 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-200' : 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-200'}`}>
            Web runtime: {support.web ? 'installed' : 'not installed'}
          </span>
          <span className={`rounded-full px-2.5 py-1 ${support.native ? 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-200' : 'bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-200'}`}>
            Linux native: {support.native ? 'installed' : 'not installed (bundled game libraries can be used)'}
          </span>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-2">
            <label htmlFor="live2d-web-upload" className="block text-sm font-medium">Cubism SDK for Web zip</label>
            <input key={`web-${uploadRevision}`} id="live2d-web-upload" type="file" accept=".zip" disabled={Boolean(uploadingSupport)} onChange={event => setSupportFiles(current => ({ ...current, web: event.target.files?.[0] || null }))} className="block w-full text-sm" />
            <button className="min-h-[44px] px-3 py-2 rounded-lg bg-blue-600 text-white hover:bg-blue-500 text-sm disabled:opacity-50" onClick={() => uploadSupport('web')} disabled={!supportFiles.web || Boolean(uploadingSupport)}>
              {uploadingSupport === 'web' ? 'Installing Web support…' : 'Install Web support'}
            </button>
          </div>
          <div className="space-y-2">
            <label htmlFor="live2d-native-upload" className="block text-sm font-medium">Cubism SDK for Native zip (optional)</label>
            <input key={`native-${uploadRevision}`} id="live2d-native-upload" type="file" accept=".zip" disabled={Boolean(uploadingSupport)} onChange={event => setSupportFiles(current => ({ ...current, native: event.target.files?.[0] || null }))} className="block w-full text-sm" />
            <button className="min-h-[44px] px-3 py-2 rounded-lg bg-blue-600 text-white hover:bg-blue-500 text-sm disabled:opacity-50" onClick={() => uploadSupport('native')} disabled={!supportFiles.native || Boolean(uploadingSupport)}>
              {uploadingSupport === 'native' ? 'Installing native support…' : 'Install native support'}
            </button>
          </div>
        </div>
      </div>
      {notice && <p role="status" className="rounded-lg bg-green-50 dark:bg-green-950/40 text-green-700 dark:text-green-300 p-3 text-sm">{notice}</p>}
      {error && <p role="alert" className="rounded-lg bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 p-3 text-sm">{error}</p>}
      {loading && !items.length ? (
        <p role="status" className="py-4 text-sm text-gray-500 dark:text-gray-400">Checking SDK cache…</p>
      ) : !items.length ? (
        <p className="py-4 text-sm text-gray-500 dark:text-gray-400">No SDKs are currently cached.</p>
      ) : (
        <ul className="divide-y divide-gray-200 dark:divide-gray-700">
          {items.map(item => {
            const protectedSdk = item.isDefault || item.inUse || Boolean(item.jobId);
            const refs = normalizeReferences(item.references);
            const mergedGames = mergeReferenceGames(refs);
            const pruneWarnings = sdkPruneWarnings(refs);
            const hasSummaryRefs = refs.lanePins.length > 0 || refs.targetCount > 0 || refs.provenanceCount > 0;
            return (
              <li key={item.release} className="py-4 space-y-3">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="font-medium font-mono">Ren’Py {item.release}</h3>
                      {item.isDefault
                        ? <span className="rounded-full bg-blue-100 dark:bg-blue-900/30 text-blue-800 dark:text-blue-200 px-2.5 py-1 text-xs">Base /renpy-sdk root · not removable</span>
                        : <span className="rounded-full bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 px-2.5 py-1 text-xs">Cached release (.vnm-sdk-versions)</span>}
                      {item.inUse && <span className="rounded-full bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 px-2.5 py-1 text-xs">In use</span>}
                      {item.jobId && <span className="rounded-full bg-blue-100 dark:bg-blue-900/30 text-blue-800 dark:text-blue-200 px-2.5 py-1 text-xs">{item.jobStatus === 'queued' ? 'Download queued' : 'Downloading'}</span>}
                    </div>
                    <p className="text-sm text-gray-500 dark:text-gray-400 mt-0 break-all">
                      {item.version || item.release} · {formatSize(item.sizeBytes)}
                      {item.isDefault ? ' · Seeds empty volumes and legacy non-lane fallback builds only.' : ''}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      {refs.lanePins.map(pin => (
                        <span key={pin.lane} className="rounded-full bg-indigo-100 dark:bg-indigo-900/30 text-indigo-800 dark:text-indigo-200 px-2 py-0.5 font-medium" data-testid={`sdk-lane-pin-badge-${item.release}-${pin.lane}`}>
                          Lane host pin: {pin.lane}
                        </span>
                      ))}
                      {refs.targetCount > 0 && (
                        <span className="rounded-full bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 px-2 py-0.5 font-medium">
                          Target override: {refs.targetCount} game{refs.targetCount === 1 ? '' : 's'}
                        </span>
                      )}
                      {refs.provenanceCount > 0 && (
                        <span className="rounded-full bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 px-2 py-0.5">
                          Built with (historical): {refs.provenanceCount}
                        </span>
                      )}
                      {!hasSummaryRefs && (
                        <span className="text-gray-500 dark:text-gray-400">No target overrides, lane pins, or retained build provenance reference this release.</span>
                      )}
                    </div>
                    {(hasSummaryRefs || refs.lanePins.length > 0) && (
                      <details className="text-xs" data-testid={`sdk-references-${item.release}`}>
                        <summary className="cursor-pointer text-gray-600 dark:text-gray-300 select-none">View referencing games &amp; lane pins</summary>
                        <div className="mt-2 space-y-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/30 p-2.5">
                          <p className="m-0 text-[11px] text-gray-500 dark:text-gray-400">
                            Target override = required for the next build unless changed. Built with = historical provenance only. Lane pins are listed per lane, not per game.
                          </p>
                          {refs.lanePins.map(pin => (
                            <div key={pin.lane} className="flex flex-wrap items-center gap-2">
                              <span className="rounded bg-indigo-100 dark:bg-indigo-900/30 text-indigo-800 dark:text-indigo-200 px-1.5 py-0.5 text-[10px] font-medium">Lane host pin</span>
                              <span className="text-gray-700 dark:text-gray-200">{pin.label}</span>
                            </div>
                          ))}
                          {mergedGames.map(game => (
                            <div key={game.id} className="flex flex-wrap items-center gap-2">
                              <span className="text-gray-800 dark:text-gray-100 truncate max-w-md">{game.title}</span>
                              {game.badges.map(badge => (
                                <span key={badge} className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${badge === 'Target override' ? 'bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200' : 'bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-200'}`}>
                                  {badge}
                                </span>
                              ))}
                            </div>
                          ))}
                          {refs.truncated && <p className="m-0 text-[11px] text-gray-500">List truncated — showing first 200 entries per role.</p>}
                        </div>
                      </details>
                    )}
                    {protectedSdk && !item.isDefault && (
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">This release is protected until its active work finishes.</p>
                    )}
                    {item.isDefault && (
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">Base root SDK is not part of cache pruning and cannot be removed here.</p>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-2 shrink-0">
                    {item.jobId && <Link className="min-h-[44px] inline-flex items-center px-3 py-2 rounded-lg bg-blue-600 text-white hover:bg-blue-500 text-sm" to={`/build-log/${item.jobId}`}>Open SDK job</Link>}
                    {item.removable && !protectedSdk && confirmRelease !== item.release && (
                      <button className="min-h-[44px] px-3 py-2 rounded-lg text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-950 text-sm" onClick={() => setConfirmRelease(item.release)} disabled={Boolean(removing)}>
                        Remove cached SDK
                      </button>
                    )}
                  </div>
                </div>
                {confirmRelease === item.release && (
                  <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-4 space-y-3">
                    {pruneWarnings.length > 0 && (
                      <div className="rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-2.5 space-y-1" data-testid={`sdk-prune-warnings-${item.release}`}>
                        {pruneWarnings.map((warning, idx) => (
                          <p key={idx} className="m-0 text-xs font-medium text-amber-900 dark:text-amber-200">{warning}</p>
                        ))}
                      </div>
                    )}
                    <p className="text-sm text-gray-700 dark:text-gray-200">
                      Remove cached Ren’Py SDK {item.release}? Playable game builds are untouched. A later build or manual preparation can download this SDK again.
                    </p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      References only trigger a re-download on future builds — they do not block removal. Active downloads/builds still block with 409 until finished.
                    </p>
                    <div className="flex flex-wrap justify-end gap-2">
                      <button className="min-h-[44px] px-3 py-2 rounded-lg bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 text-sm" onClick={() => setConfirmRelease(null)} disabled={removing === item.release}>Keep SDK</button>
                      <button className="min-h-[44px] px-3 py-2 rounded-lg bg-red-600 text-white hover:bg-red-500 text-sm disabled:opacity-50" onClick={() => remove(item.release)} disabled={removing === item.release}>
                        {removing === item.release ? 'Removing…' : 'Remove cached SDK'}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
