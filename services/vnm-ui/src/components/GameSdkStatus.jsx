import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../hooks/useApi';
import useAuth from '../hooks/useAuth';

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
  const [targetInput, setTargetInput] = useState('');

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

  async function applyCustomTarget() {
    const value = targetInput.trim();
    if (!/^\d+\.\d+\.\d+$/.test(value)) {
      setError('Enter an SDK version like 7.6.3 (major.minor.patch).');
      return;
    }
    if (await savePolicy(value)) setTargetInput('');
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
      {isAdmin && (
        <div className="mt-3 border-t border-white/10 pt-2.5">
          <label htmlFor={`sdk-target-${gameId}`} className="block text-xs font-medium text-gray-300">Build target override</label>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <input
              id={`sdk-target-${gameId}`}
              type="text"
              value={targetInput}
              onChange={(e) => setTargetInput(e.target.value)}
              placeholder={targetRelease || 'e.g. 7.6.3'}
              data-testid="sdk-target-input"
              className="w-28 rounded-md bg-gray-800 border border-white/15 px-2 py-1 text-xs font-mono text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
            <button
              type="button"
              onClick={applyCustomTarget}
              disabled={policySaving || !targetInput.trim()}
              data-testid="sdk-target-apply"
              className="px-2.5 py-1 rounded-md text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50"
            >
              Set target
            </button>
            <button
              type="button"
              onClick={() => { setTargetInput('7.6.3'); savePolicy('7.6.3'); }}
              disabled={policySaving || targetRelease === '7.6.3'}
              data-testid="sdk-target-763"
              title="Latest 7-series web-capable SDK target; compatible with many 7.4 / 7.5 games"
              className="px-2.5 py-1 rounded-md text-xs font-medium bg-indigo-600/80 hover:bg-indigo-500 text-white disabled:opacity-50"
            >
              {targetRelease === '7.6.3' ? 'Target: 7.6.3 ✓' : 'Use 7.6.3'}
            </button>
          </div>
          <p className="mt-1.5 mb-0 text-[11px] text-gray-400">Applies to the next build and downloads that SDK automatically if not cached. With an existing web build, a different target builds into a separate slot by default.</p>
        </div>
      )}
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
