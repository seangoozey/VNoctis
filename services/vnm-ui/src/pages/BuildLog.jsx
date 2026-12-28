import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import useBuildLog, { MAX_RETAINED_LOG_LINES } from '../hooks/useBuildLog';
import api from '../hooks/useApi';
import { stageLabels, groupLogLines } from '../utils/jobLog';

const DEFAULT_VISIBLE_ITEMS = 5000;

/**
 * Collapsible progress group. Rows are mounted into the DOM only while open so a
 * group of 20,000 progress lines costs a single <summary> node while collapsed.
 */
function LogGroup({ item, expandAll, renderRow }) {
  const detailsRef = useRef(null);
  const [open, setOpen] = useState(expandAll);
  useEffect(() => {
    if (detailsRef.current) detailsRef.current.open = expandAll;
    setOpen(expandAll);
  }, [expandAll]);

  const summaryText = item.total != null
    ? `${item.label} — ${item.count.toLocaleString()} progress lines (${item.firstProgress}–${item.lastProgress} of ${item.total}; log lines ${item.firstNum.toLocaleString()}–${item.lastNum.toLocaleString()}) · click to expand`
    : `${item.label} — ${item.count.toLocaleString()} progress lines (log lines ${item.firstNum.toLocaleString()}–${item.lastNum.toLocaleString()}) · click to expand`;

  return (
    <details
      ref={detailsRef}
      onToggle={(e) => { setOpen(e.currentTarget.open); }}
      data-testid="log-progress-group"
      className="my-1 mx-3 rounded-lg border border-gray-800 bg-gray-900/50"
    >
      <summary className="cursor-pointer px-3 py-1.5 text-xs font-sans text-blue-300 hover:text-blue-200 select-none">
        {summaryText}
      </summary>
      {open && (
        <div className="border-t border-gray-800 py-1">
          {item.lines.map(renderRow)}
        </div>
      )}
    </details>
  );
}

/**
 * Standalone retained job log viewer, linked from Jobs and game launchers.
 *
 * Route: /build-log/:jobId
 */
export default function BuildLog() {
  const { jobId } = useParams();
  const navigate = useNavigate();
  const { lines, connected, error, stage, status: liveStatus, omitted, loadingHistory } = useBuildLog(jobId);
  const [job, setJob] = useState(null);
  const [jobError, setJobError] = useState(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [copied, setCopied] = useState(false);
  const [filter, setFilter] = useState('');
  const [showAllLines, setShowAllLines] = useState(false);
  const [expandGroups, setExpandGroups] = useState(false);
  const logEndRef = useRef(null);
  const logContainerRef = useRef(null);

  // Fetch build job metadata
  useEffect(() => {
    if (!jobId) return;
    api.get(`/jobs/${jobId}`)
      .then(setJob)
      .catch((err) => setJobError(err.message || 'Failed to load build job'));
  }, [jobId]);

  // Auto-scroll when new lines arrive (if enabled)
  useEffect(() => {
    if (autoScroll && !loadingHistory) {
      logEndRef.current?.scrollIntoView({ behavior: 'auto' });
    }
  }, [lines, autoScroll, loadingHistory]);

  // Detect manual scroll to disable auto-scroll
  const handleScroll = useCallback(() => {
    const el = logContainerRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    setAutoScroll(atBottom);
  }, []);

  // Copy log to clipboard
  const handleCopy = useCallback(() => {
    const text = lines.join('\n');
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }, [lines]);

  // Filtered lines and collapsed progress groups (computed once per lines/filter change)
  const { filteredLines, groupedItems } = useMemo(() => {
    const numbered = lines.map((line, i) => ({ line, num: i + 1 }));
    const filtered = filter
      ? numbered.filter(({ line }) => line.toLowerCase().includes(filter.toLowerCase()))
      : numbered;
    return { filteredLines: filtered, groupedItems: groupLogLines(filtered) };
  }, [lines, filter]);

  const visibleItems = showAllLines ? groupedItems : groupedItems.slice(-DEFAULT_VISIBLE_ITEMS);
  const hiddenItemCount = groupedItems.length - visibleItems.length;
  const groupCount = useMemo(() => groupedItems.reduce((n, item) => n + (item.type === 'group' ? 1 : 0), 0), [groupedItems]);

  // Status styling
  const statusConfig = {
    queued:    { label: 'Queued',    color: 'text-yellow-400', bg: 'bg-yellow-500/10', ring: 'ring-yellow-500/30' },
    building:  { label: 'Building',  color: 'text-blue-400',   bg: 'bg-blue-500/10',   ring: 'ring-blue-500/30' },
    running:   { label: 'Processing', color: 'text-blue-400', bg: 'bg-blue-500/10', ring: 'ring-blue-500/30' },
    done:      { label: 'Completed', color: 'text-green-400',  bg: 'bg-green-500/10',  ring: 'ring-green-500/30' },
    failed:    { label: 'Failed',    color: 'text-red-400',    bg: 'bg-red-500/10',    ring: 'ring-red-500/30' },
    cancelled: { label: 'Cancelled', color: 'text-gray-400',   bg: 'bg-gray-500/10',   ring: 'ring-gray-500/30' },
  };

  const status = statusConfig[liveStatus || job?.status] || statusConfig.queued;

  // Line coloring based on content
  const getLineClass = (line) => {
    if (line.includes('❌') || line.includes('FAILED') || line.includes('Error')) {
      return 'text-red-400';
    }
    if (line.includes('✅') || line.includes('successful')) {
      return 'text-green-400';
    }
    if (line.includes('⚠️') || line.includes('WARNING') || line.includes('warn')) {
      return 'text-yellow-400';
    }
    if (line.startsWith('[vnm-builder]')) {
      return 'text-blue-300';
    }
    if (line.startsWith('[compressor]')) {
      return 'text-purple-300';
    }
    return 'text-gray-300';
  };

  const renderRow = ({ line, num }) => (
    <div key={num} className="flex hover:bg-gray-900/50 group">
      <div className="py-0 px-3 text-right text-gray-600 select-none text-xs w-14 shrink-0 align-top sticky left-0 bg-gray-950 group-hover:bg-gray-900 border-r border-gray-800/50 leading-6">
        {num}
      </div>
      <div className={`py-0 px-4 flex-1 min-w-0 whitespace-pre-wrap break-all leading-6 ${getLineClass(line)}`}>
        {line}
      </div>
    </div>
  );

  return (
    <div className="h-screen overflow-hidden bg-gray-950 text-gray-100 flex flex-col">
      {/* Header bar — pinned above the scrolling log container */}
      <header className="sticky top-0 z-20 shrink-0 bg-gray-900 border-b border-gray-800 px-4 py-3 flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            to="/admin/jobs"
            onClick={(e) => {
              // Return to the page you opened the log from (e.g. game modal on
              // Library) when there is SPA history; direct links go to Jobs.
              if (window.history.state?.idx > 0) { e.preventDefault(); navigate(-1); }
            }}
            className="text-gray-400 hover:text-white transition-colors shrink-0"
            title="Back"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 19.5 3 12m0 0 7.5-7.5M3 12h18" />
            </svg>
          </Link>
          <div className="min-w-0">
            <h1 className="text-lg font-bold text-white truncate flex items-center gap-2">
              <svg className="w-5 h-5 text-gray-400 shrink-0" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 0 0-3.375-3.375h-1.5A1.125 1.125 0 0 1 13.5 7.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 0 0-9-9Z" />
              </svg>
              {job?.kind === 'import' ? 'Import Log' : job?.kind === 'sdk' ? 'SDK Download Log' : 'Build Log'}
            </h1>
            <p className="text-xs text-gray-500 font-mono truncate">
              {job?.title || jobId} · {stageLabels[stage] || stage || status.label}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          <button className="px-3 py-2 bg-gray-800 hover:bg-gray-700 rounded-lg text-sm" onClick={async () => {
            try {
              const response = await fetch(`/api/v1/jobs/${encodeURIComponent(jobId)}/log?download=1`, { headers: { Authorization: `Bearer ${localStorage.getItem('vnm-token') || ''}` } });
              if (!response.ok) throw new Error('Log download failed.');
              const url = URL.createObjectURL(await response.blob());
              const link = document.createElement('a'); link.href = url; link.download = `${jobId}.log`; link.click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            } catch (error) { setJobError(error.message); }
          }}>Download full log</button>
          {omitted > 0 && <span className="text-xs text-gray-400">Retaining the latest {MAX_RETAINED_LOG_LINES.toLocaleString()} lines in memory. Download full log for complete output.</span>}
          {/* Status badge */}
          {job && (
            <span className={`px-3 py-1 rounded-full text-xs font-semibold ring-1 ${status.color} ${status.bg} ${status.ring}`}>
              {job.status === 'building' && (
                <span className="inline-block w-2 h-2 bg-blue-400 rounded-full animate-pulse mr-1.5 align-middle" />
              )}
              {status.label}
            </span>
          )}

          {/* Connection indicator */}
          {connected && (
            <span className="flex items-center gap-1.5 text-xs text-green-400">
              <span className="w-2 h-2 bg-green-400 rounded-full animate-pulse" />
              Live
            </span>
          )}

          {/* Filter */}
          <div className="relative">
            <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-500" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z" />
            </svg>
            <input
              type="text"
              placeholder="Filter log…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="pl-8 pr-3 py-1.5 text-xs bg-gray-800 border border-gray-700 rounded-lg text-gray-300 placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-blue-500 focus:border-blue-500 w-40"
            />
          </div>

          {/* Copy button */}
          <button
            onClick={handleCopy}
            className="px-3 py-1.5 text-xs bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 rounded-lg transition-colors flex items-center gap-1.5"
            title="Copy log to clipboard"
          >
            {copied ? (
              <>
                <svg className="w-3.5 h-3.5 text-green-400" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
                </svg>
                Copied
              </>
            ) : (
              <>
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15.666 3.888A2.25 2.25 0 0 0 13.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 0 1-.75.75H9.75a.75.75 0 0 1-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 0 1-2.25 2.25H6.75A2.25 2.25 0 0 1 4.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 0 1 1.927-.184" />
                </svg>
                Copy
              </>
            )}
          </button>

          {/* Line count */}
          <span className="text-xs text-gray-500">
            {lines.length.toLocaleString()}{filter ? ` (${filteredLines.length.toLocaleString()} match)` : ''} lines
          </span>
        </div>
      </header>

      {/* Job metadata bar */}
      {job && (
        <div className="bg-gray-900/50 border-b border-gray-800/50 px-4 py-2 flex items-center gap-4 text-xs text-gray-500 flex-wrap">
          {job.gameId && (
            <span>Game: <span className="text-gray-400 font-mono">{job.gameId}</span></span>
          )}
          {job.createdAt && (
            <span>Started: <span className="text-gray-400">{new Date(job.createdAt).toLocaleString()}</span></span>
          )}
          {job.completedAt && (
            <span>Finished: <span className="text-gray-400">{new Date(job.completedAt).toLocaleString()}</span></span>
          )}
          {job.completedAt && job.createdAt && (
            <span>Duration: <span className="text-gray-400">
              {Math.round((new Date(job.completedAt) - new Date(job.createdAt)) / 1000)}s
            </span></span>
          )}
        </div>
      )}

      {/* Error state */}
      {jobError && (
        <div className="px-4 py-3 bg-red-500/10 border-b border-red-500/20 text-red-400 text-sm flex items-center gap-2">
          <svg className="w-4 h-4 shrink-0" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z" />
          </svg>
          {jobError}
        </div>
      )}

      {/* Log content */}
      <div
        ref={logContainerRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 overflow-y-auto font-mono text-sm leading-6 select-text"
      >
        {loadingHistory && (
          <div className="flex items-center justify-center h-full text-gray-400" data-testid="log-history-loading">
            <div className="text-center">
              <div className="mx-auto mb-4 w-8 h-8 border-2 border-gray-700 border-t-blue-400 rounded-full animate-spin" />
              <p>Loading build log…</p>
            </div>
          </div>
        )}

        {!loadingHistory && lines.length === 0 && !error && !jobError && (
          <div className="flex items-center justify-center h-full text-gray-600">
            <div className="text-center">
              {connected ? (
                <>
                  <div className="mx-auto mb-4 w-8 h-8 border-2 border-gray-700 border-t-blue-400 rounded-full animate-spin" />
                  <p>Waiting for build output…</p>
                </>
              ) : (
                <>
                  <svg className="w-12 h-12 mx-auto mb-3 text-gray-700" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 0 0-3.375-3.375h-1.5A1.125 1.125 0 0 1 13.5 7.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 0 0-9-9Z" />
                  </svg>
                  <p>Connecting to build log…</p>
                </>
              )}
            </div>
          </div>
        )}

        {(!loadingHistory && groupedItems.length > 0) && (
          <div className="sticky top-0 z-10 bg-gray-900/95 backdrop-blur border-b border-gray-800 px-4 py-1.5 flex flex-wrap items-center justify-between gap-2 font-sans text-xs text-gray-400">
            <span>
              Viewing {visibleItems.length.toLocaleString()} of {groupedItems.length.toLocaleString()} entries ({filteredLines.length.toLocaleString()} log lines)
              {hiddenItemCount > 0 ? ` · ${hiddenItemCount.toLocaleString()} earlier entries hidden` : ''}
              {groupCount > 0 ? ` · ${groupCount} progress group${groupCount === 1 ? '' : 's'} collapsed` : ''}
            </span>
            <div className="flex items-center gap-2">
              {groupCount > 0 && (
                <button
                  type="button"
                  data-testid="log-expand-groups-toggle"
                  onClick={() => setExpandGroups(value => !value)}
                  className="px-2.5 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-200 border border-gray-700"
                >
                  {expandGroups ? 'Collapse progress groups' : 'Expand progress groups'}
                </button>
              )}
              {(hiddenItemCount > 0 || showAllLines) && (
                <button
                  type="button"
                  data-testid="log-show-all-toggle"
                  onClick={() => setShowAllLines(value => !value)}
                  className="px-2.5 py-1 rounded bg-blue-600/80 hover:bg-blue-500 text-white"
                >
                  {showAllLines ? 'Show latest 5,000 entries' : 'Show all entries'}
                </button>
              )}
            </div>
          </div>
        )}

        <div data-testid="build-log-lines">
          {!loadingHistory && visibleItems.map((item) => item.type === 'group' ? (
            <LogGroup key={item.key} item={item} expandAll={expandGroups} renderRow={renderRow} />
          ) : renderRow(item))}
        </div>

        {error && !loadingHistory && (
          <div className="px-4 py-2 text-red-400 text-sm">
            ⚠ {error}
          </div>
        )}

        <div ref={logEndRef} />
      </div>

      {/* Auto-scroll indicator */}
      {!autoScroll && lines.length > 0 && (
        <button
          onClick={() => {
            setAutoScroll(true);
            logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
          }}
          className="fixed bottom-6 right-6 px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-full shadow-lg transition-colors flex items-center gap-2"
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 13.5 12 21m0 0-7.5-7.5M12 21V3" />
          </svg>
          Scroll to bottom
        </button>
      )}
    </div>
  );
}
