import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../hooks/useApi';
import useAuth from '../hooks/useAuth';
import { buildSdkTargetChoices, DEFAULT_POLICY_VALUE } from '../lib/sdkTargets';

const policyLabels = {
  'series-pinned': series => `Pinned ${series} series target`,
  'exact-fallback': () => 'Exact release fallback',
  'game-override': () => 'Per-game SDK override',
  configured: () => 'Server fallback SDK',
};

const stateLabels = {
  configured: 'Configured SDK cached',
  cached: 'Matching SDK cached',
  missing: 'SDK download required',
  preparing: 'SDK download in progress',
};

export default function GameSdkStatus({ gameId }) {
  const { isAdmin } = useAuth();
  const [sdk, setSdk] = useState(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [policySaving, setPolicySaving] = useState(false);
  const [cachedSdks, setCachedSdks] = useState([]);

  useEffect(() => {
    if (!isAdmin || !gameId) return undefined;
    const controller = new AbortController();
    api.get('/sdk', { signal: controller.signal })
      .then(result => setCachedSdks(Array.isArray(result?.items) ? result.items : []))
      .catch(() => { /* dropdown still offers Recommended, Target, and default */ });
    return () => controller.abort();
  }, [gameId, isAdmin, revision]);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setSdk(null);
    setError('');
    api.get(`/games/${gameId}/sdk`, { signal: controller.signal })
      .then(result => { if (active) setSdk(result); })
      .catch(reason => {
        if (active && reason.name !== 'AbortError') setError(reason.message || 'SDK status could not be checked.');
      });
    return () => { active = false; controller.abort(); };
  }, [gameId, revision]);

  useEffect(() => {
    if (sdk?.status !== 'preparing') return undefined;
    const timer = setTimeout(() => setRevision(value => value + 1), 2000);
    return () => clearTimeout(timer);
  }, [sdk?.status, sdk?.jobStatus, revision]);

  async function prepare() {
    setBusy(true);
    setError('');
    try {
      const result = await api.post(`/games/${gameId}/sdk/prepare`);
      setSdk(result);
    } catch (reason) {
      setError(reason.message || 'SDK preparation could not be queued.');
    } finally {
      setBusy(false);
    }
  }

  async function savePolicy(targetRelease) {
    setPolicySaving(true);
    setError('');
    try {
      const result = await api.put(`/games/${gameId}/sdk/policy`, { targetRelease });
      setSdk(result);
      return true;
    } catch (reason) {
      setError(reason.message || 'SDK policy override could not be saved.');
      return false;
    } finally {
      setPolicySaving(false);
    }
  }

  function handleTargetSelect(event) {
    const value = event.target.value;
    savePolicy(value === DEFAULT_POLICY_VALUE ? null : value);
  }

  const state = sdk?.status;
  const targetRelease = sdk?.targetRelease || sdk?.release;
  const originalRelease = sdk?.gameVersion?.match(/^\d+\.\d+\.\d+/)?.[0] || null;
  const policyLabel = sdk?.policy ? (policyLabels[sdk.policy]?.(sdk.series) || sdk.policy) : null;
  const stateLabel = state === 'configured' && !sdk.cached
    ? 'Server SDK unavailable'
    : state === 'preparing' && sdk.jobStatus === 'queued'
      ? 'SDK download queued'
      : stateLabels[state] || 'Checking SDK…';
  const stateColor = ['configured', 'cached'].includes(state)
    ? 'text-emerald-300'
    : state === 'missing' || (state === 'configured' && !sdk.cached)
      ? 'text-amber-300'
      : 'text-blue-300';

  return (
    <section className="mb-5 rounded-lg border border-white/10 bg-gray-900/40 p-3 text-left" aria-label="Ren’Py SDK status">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-medium text-white">Ren’Py SDK</h3>
        <span className={`text-xs font-medium ${stateColor}`}>{stateLabel}</span>
      </div>
      <dl className="mt-2 space-y-1 text-xs">
        <div className="flex justify-between gap-3">
          <dt className="text-gray-400">Game engine</dt>
          <dd className="font-mono text-gray-200 text-right break-all">{sdk?.gameVersion || (sdk ? 'Not detected' : '—')}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-gray-400">Build SDK</dt>
          <dd className="font-mono text-gray-200 text-right break-all">{sdk ? (state === 'configured' ? sdk.configuredVersion : sdk.release) || '—' : '—'}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-gray-400">Target release</dt>
          <dd className="font-mono text-gray-200">{targetRelease || '—'}</dd>
        </div>
        {policyLabel && (
          <div className="flex justify-between gap-3">
            <dt className="text-gray-400">Selection policy</dt>
            <dd className="text-gray-200 text-right">{policyLabel}</dd>
          </div>
        )}
      </dl>
      {isAdmin && (() => {
        const choices = buildSdkTargetChoices({
          policy: sdk?.policy || null,
          targetRelease,
          originalRelease,
          cachedReleases: cachedSdks.map(item => item?.release),
        });
        const value = sdk?.policy === 'game-override' && targetRelease ? targetRelease : DEFAULT_POLICY_VALUE;
        return (
          <div className="mt-3 border-t border-white/10 pt-2.5">
            <label htmlFor={`sdk-target-${gameId}`} className="block text-xs font-medium text-gray-300">Build target SDK</label>
            <select
              id={`sdk-target-${gameId}`}
              value={value}
              onChange={handleTargetSelect}
              disabled={policySaving || !sdk}
              data-testid="sdk-target-select"
              className="mt-1.5 w-full rounded-md bg-gray-800 border border-white/15 px-2.5 py-1.5 text-xs text-white focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:opacity-50"
            >
              {choices.filter(c => c.kind === 'recommended' || c.kind === 'original').map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
              {(() => {
                const downloaded = choices.filter(c => c.kind === 'cached');
                return downloaded.length > 0 ? (
                  <optgroup label="Downloaded SDKs">
                    {downloaded.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                  </optgroup>
                ) : null;
              })()}
              {choices.filter(c => c.kind === 'current' || c.kind === 'policy').map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
            </select>
            <p className="mt-1.5 mb-0 text-[11px] text-gray-400">Recommended is 8.5.2 (until SDK policy review), Target is the version this game ships with, and the list below contains SDKs already downloaded to this server. Start Build downloads a missing target automatically. With an existing web build, a different target builds into a separate slot by default.</p>
          </div>
        );
      })()}
      {state === 'missing' && (
        <p className="mt-2 text-xs text-gray-400">Start Build will queue the download automatically.</p>
      )}
      {state === 'configured' && !sdk.cached && (
        <p className="mt-2 text-xs text-amber-300">Restore the configured server SDK before building.</p>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-red-400 break-words">{error}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-3">
        {sdk?.jobId && (
          <Link to={`/build-log/${sdk.jobId}`} className="text-xs text-blue-400 hover:text-blue-300 focus-visible:underline">
            Open SDK job
          </Link>
        )}
        {isAdmin && state === 'missing' && (
          <button
            type="button"
            onClick={prepare}
            disabled={busy}
            className="text-xs font-medium text-blue-400 hover:text-blue-300 focus-visible:underline disabled:opacity-50"
          >
            {busy ? 'Queueing…' : 'Prepare SDK'}
          </button>
        )}
        {isAdmin && originalRelease && targetRelease !== originalRelease && (
          <button type="button" onClick={() => savePolicy(originalRelease)} disabled={policySaving} className="text-xs text-amber-300 hover:text-amber-200 focus-visible:underline disabled:opacity-50">
            {policySaving ? 'Saving…' : `Use original SDK ${originalRelease}`}
          </button>
        )}
        {isAdmin && sdk?.policy === 'game-override' && (
          <button type="button" onClick={() => savePolicy(null)} disabled={policySaving} className="text-xs text-blue-400 hover:text-blue-300 focus-visible:underline disabled:opacity-50">
            {policySaving ? 'Saving…' : 'Use default SDK policy'}
          </button>
        )}
        {error && (
          <button type="button" onClick={() => setRevision(value => value + 1)} className="text-xs text-gray-400 hover:text-white focus-visible:underline">
            Check again
          </button>
        )}
      </div>
    </section>
  );
}
