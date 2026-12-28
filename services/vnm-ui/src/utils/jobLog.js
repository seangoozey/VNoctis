export function appendLogChunk(text, pending = '', done = false) {
  const parts = (pending + text).split(/\r\n|\r|\n/);
  const remainder = parts.pop() || '';
  if (done && remainder) parts.push(remainder);
  return { lines: parts.map(line => line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')).filter(line => line.trim()), pending: done ? '' : remainder };
}

const NUMBERED_PROGRESS_DASH_RE = /^(.{2,140}?)\s*-\s*(\d+)\s+of\s+(\d+)\s*$/;
const NUMBERED_PROGRESS_SPACE_RE = /^(.{2,100}?)\s+(\d+)\s+of\s+(\d+)\s*$/;
const COMPRESSOR_TICK_RE = /^\[compressor\]\s+(\d+)\/(\d+)\s*\(\d+%\)/;
const CREATE_PKG_RE = /creating package/i;

function parseProgressLine(line) {
  const dash = NUMBERED_PROGRESS_DASH_RE.exec(line);
  const space = dash ? null : NUMBERED_PROGRESS_SPACE_RE.exec(line);
  const m = dash || space;
  if (m) {
    const current = Number(m[2]);
    const total = Number(m[3]);
    if (Number.isFinite(current) && Number.isFinite(total)) {
      const label = m[1].trim();
      return { groupKey: `num:${label.toLowerCase()}:${total}`, label, kind: 'progress', current, total };
    }
  }
  const comp = COMPRESSOR_TICK_RE.exec(line);
  if (comp) {
    return {
      groupKey: `compressor:${comp[2]}`,
      label: '[compressor] progress',
      kind: 'progress',
      current: Number(comp[1]),
      total: Number(comp[2]),
    };
  }
  if (CREATE_PKG_RE.test(line)) {
    const base = line.replace(/\d+/g, 'N').trim().slice(0, 80);
    return { groupKey: `create:${base.toLowerCase()}`, label: 'Creating package', kind: 'package', current: null, total: null };
  }
  return null;
}

/**
 * Group runs of repetitive build progress / compressor lines into collapsible
 * items (web zip N of M, Creating package, [compressor] N/M (P%) ticks, and
 * similar numbered N-of-M packaging lines). Runs shorter than `minRun` stay as
 * individual lines. Line numbers (`num`) are preserved so nothing is lost.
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
        kind: runInfo.kind,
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
    if (info && runInfo && info.groupKey === runInfo.groupKey) {
      runInfo.lastCurrent = info.current ?? runInfo.lastCurrent;
      run.push(item);
    } else if (info) {
      flush();
      runInfo = { groupKey: info.groupKey, label: info.label, kind: info.kind, total: info.total, firstCurrent: info.current, lastCurrent: info.current };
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
