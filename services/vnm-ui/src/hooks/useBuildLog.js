import { useState, useEffect } from 'react';
import { appendLogChunk } from '../utils/jobLog';

export const MAX_RETAINED_LOG_LINES = 500000;
const MAX_PAGE_BYTES = 8 * 1024 * 1024; // 8 MiB per page while catching up on history

/**
 * Load from byte cursor 0 to end of log. During initial history catch-up, pages
 * are fetched back-to-back at up to 8 MiB each and committed to state ONCE once
 * caught up (never streamed out to look like a live build). For running jobs,
 * subsequent polls append only new output.
 */
export default function useBuildLog(jobId) {
  const [state, setState] = useState({ lines: [], connected: false, loadingHistory: true, error: null });
  useEffect(() => {
    let active = true, timer, offset = 0, pending = '';
    let bufferedLines = [], omitted = 0, lastStage, lastStatus, lastDone = false;
    const controller = new AbortController();
    setState({ lines: [], connected: false, loadingHistory: true, error: null });
    if (!jobId) { setState({ lines: [], connected: false, loadingHistory: false, error: null }); return () => controller.abort(); }

    function appendChunk(text, eof) {
      const next = appendLogChunk(text, pending, eof);
      pending = next.pending;
      bufferedLines = bufferedLines.concat(next.lines);
      if (bufferedLines.length > MAX_RETAINED_LOG_LINES) {
        const excess = bufferedLines.length - MAX_RETAINED_LOG_LINES;
        bufferedLines = bufferedLines.slice(excess);
        omitted += excess;
      }
    }

    async function poll() {
      if (controller.signal.aborted || !active) return;
      let delay = 1500;
      try {
        // Catch up to the end of the current log file without sleeping between pages.
        while (active && !controller.signal.aborted) {
          const response = await fetch(`/api/v1/jobs/${encodeURIComponent(jobId)}/log?offset=${offset}&maxBytes=${MAX_PAGE_BYTES}`, {
            cache: 'no-store', headers: { Authorization: `Bearer ${localStorage.getItem('vnm-token') || ''}` }, signal: controller.signal,
          });
          if (!response.ok) throw Object.assign(new Error(`Log unavailable (${response.status})`), { permanent: [401, 403, 404].includes(response.status) });
          const data = await response.json();
          if (!active) return;
          if (data.reset) { offset = 0; pending = ''; bufferedLines = []; omitted = 0; }
          lastDone = Boolean(data.done);
          appendChunk(data.text, lastDone && data.offset >= data.size);
          offset = data.offset;
          lastStage = data.stage; lastStatus = data.status;
          if (lastDone && offset >= data.size) break; // finished log fully read
          if (offset < data.size) {
            await new Promise(r => setTimeout(r, 0)); // yield between large pages
            continue;
          }
          break; // caught up to live tail
        }
        if (!active) return;
        setState({ lines: bufferedLines.slice(), connected: !lastDone, loadingHistory: false, omitted, stage: lastStage, status: lastStatus, error: null });
        // Terminal jobs stop polling entirely; live jobs poll on interval.
        if (lastDone) return;
        delay = 1200;
      } catch (error) {
        if (!active) return;
        const message = error.permanent ? error.message : 'Connection interrupted. Retained output will resume automatically.';
        setState(previous => ({ ...previous, connected: false, loadingHistory: false, error: message }));
        if (error.permanent) return;
        delay = 2000;
      }
      if (active && !controller.signal.aborted) timer = setTimeout(() => { poll().catch(() => {}); }, delay);
    }
    poll().catch(() => {});
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [jobId]);
  return state;
}
