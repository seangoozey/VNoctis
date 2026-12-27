export function appendLogChunk(text, pending = '', done = false) {
  const parts = (pending + text).split(/\r\n|\r|\n/);
  const remainder = parts.pop() || '';
  if (done && remainder) parts.push(remainder);
  return { lines: parts.map(line => line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')).filter(line => line.trim()), pending: done ? '' : remainder };
}

const WEB_ZIP_PROGRESS_RE = /^(.*writing the web zip package.*?)\s*-\s*(\d+)\s+of\s+(\d+)\s*$/i;

function parseProgressLine(line) {
  const m = WEB_ZIP_PROGRESS_RE.exec(line);
  if (!m) return null;
  const current = Number(m[2]);
  const total = Number(m[3]);
  if (!Number.isFinite(current) || !Number.isFinite(total)) return null;
  return { label: m[1].trim() || 'Writing the web zip package', current, total };
}

/**
 * Group runs of repeated zip-progress lines into collapsible items so an
 * 8,500-line packaging progress stream renders as a single summary row.
 * Input/output items carry original 1-based line numbers (`num`).
 * Runs shorter than `minRun` stay as individual lines.
 */
export function groupLogLines(entries, minRun = 3) {
  const out = [];
  const list = Array.isArray(entries) ? entries : [];
  let run = [];
  let runInfo = null;
  let fallbackNum = 0;

  const flush = () => {
    if (run.length >= minRun && runInfo) {
      out.push({
        type: 'group',
        key: `progress-${run[0].num}`,
        label: runInfo.label,
        count: run.length,
        firstNum: run[0].num,
        lastNum: run[run.length - 1].num,
        firstProgress: runInfo.firstCurrent,
        lastProgress: runInfo.lastCurrent,
        total: runInfo.total,
        lines: run,
      });
    } else {
      for (const item of run) out.push({ type: 'line', line: item.line, num: item.num });
    }
    run = [];
    runInfo = null;
  };

  for (const entry of list) {
    const line = typeof entry === 'string' ? entry : entry?.line;
    const num = (typeof entry !== 'string' && entry?.num != null) ? entry.num : ++fallbackNum;
    const item = { line, num };
    const info = typeof line === 'string' ? parseProgressLine(line) : null;
    if (info && runInfo && info.label === runInfo.label && info.total === runInfo.total) {
      if (run.length === 0) runInfo.firstCurrent = info.current;
      runInfo.lastCurrent = info.current;
      run.push(item);
    } else if (info) {
      flush();
      runInfo = { label: info.label, total: info.total, firstCurrent: info.current, lastCurrent: info.current };
      run.push(item);
    } else {
      flush();
      out.push({ type: 'line', line, num });
    }
  }
  flush();
  return out;
}

export const stageLabels = {
  uploading: 'Uploading / waiting for browser', verifying: 'Verifying archive checksum',
  queued: 'Queued', preparing: 'Preparing game files', 'builder-queued': 'Waiting for build worker',
  'selecting-sdk': 'Selecting matching Ren’Py SDK', 'downloading-sdk': 'Downloading Ren’Py SDK', downloading: 'Downloading archive', inspecting: 'Inspecting archive', extracting: 'Extracting archive',
  'unpacking-rpa': 'Unpacking game assets', optimizing: 'Optimizing images', packaging: 'Building web distribution',
  publishing: 'Publishing completed files', scanning: 'Registering game', building: 'Building',
  done: 'Completed', failed: 'Failed', cancelled: 'Cancelled',
};
