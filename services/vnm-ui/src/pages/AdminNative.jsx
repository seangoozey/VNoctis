import { useState } from 'react';
import NativeSessionsPanel from '../components/NativeSessionsPanel';
import NativeBenchPanel from '../components/NativeBenchPanel';
import NativeSupervisorPanel from '../components/NativeSupervisorPanel';

export default function AdminNative() {
  const [tab, setTab] = useState('sessions');
  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-5">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Native Streaming Admin</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">Live container sessions and objective latency benchmarks.</p>
        </div>
        <div className="flex items-center gap-1 rounded-xl bg-gray-200/70 dark:bg-gray-800 p-1" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'sessions'}
            onClick={() => setTab('sessions')}
            className={`px-4 py-2 rounded-lg text-sm font-semibold transition-colors ${tab === 'sessions' ? 'bg-white dark:bg-gray-900 shadow text-gray-900 dark:text-white' : 'text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-white'}`}
          >
            Sessions
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'benchmarks'}
            onClick={() => setTab('benchmarks')}
            className={`px-4 py-2 rounded-lg text-sm font-semibold transition-colors ${tab === 'benchmarks' ? 'bg-white dark:bg-gray-900 shadow text-gray-900 dark:text-white' : 'text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-white'}`}
            data-testid="native-tab-benchmarks"
          >
            Benchmarks
          </button>
        </div>
      </div>

      <NativeSupervisorPanel />

      {tab === 'sessions' ? <NativeSessionsPanel /> : <NativeBenchPanel />}
    </div>
  );
}
