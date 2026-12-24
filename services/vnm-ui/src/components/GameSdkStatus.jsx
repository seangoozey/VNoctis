import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../hooks/useApi';
import useAuth from '../hooks/useAuth';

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

  const state = sdk?.status;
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
          <dt className="text-gray-400">Required release</dt>
          <dd className="font-mono text-gray-200">{sdk?.release || '—'}</dd>
        </div>
      </dl>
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
        {error && (
          <button type="button" onClick={() => setRevision(value => value + 1)} className="text-xs text-gray-400 hover:text-white focus-visible:underline">
            Check again
          </button>
        )}
      </div>
    </section>
  );
}
