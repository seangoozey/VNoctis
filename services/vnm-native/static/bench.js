/* vnm-native objective bench suite UI (Milestone B1).
 * Self-contained IIFE: no top-level lexical collisions with index.html.
 * Timing rule: round-trip latencies are measured with browser performance.now() only,
 * matched by runToken + seq; timeouts are never dropped silently.
 */
(function () {
  'use strict';

  const UI_STAMP_FALLBACK = 'bench-v1';
  const SYNC_STORAGE_KEY = 'vnmBenchPendingSync.v1';

  const runner = {
    active: false,
    cancel: false,
    pausedByScene: false,
    phase: 'idle',
    runId: null,
    runToken: null,
    sessionId: null,
    ws: null,
    pc: null,
    mediaStream: null,
    renderMode: 'video',
    hello: null,
    videoTrack: null,
    iceServers: [],
    canvasReader: null,
    canvasPumpActive: false,
    canvasPending: null,
    canvasDrawScheduled: false,
    canvasDrawn: 0,
    canvasDropped: 0,
    pendingPongs: new Map(),
    benchAcks: {},
    benchAckWaiters: {},
    benchStageWaiters: {},
    pendingXTail: null,
    pingSeq: 1,
    xtSeqBase: 10000,
    caseCounter: 0,
    orderCounter: 0,
    totalCases: 0,
    doneCases: 0,
    pendingSync: [],
    lastRunId: null,
    onPauseContinue: null,
  };

  try {
    const raw = localStorage.getItem(SYNC_STORAGE_KEY);
    runner.pendingSync = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(runner.pendingSync)) runner.pendingSync = [];
  } catch { runner.pendingSync = []; }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function pctOf(arr, q) {
    if (!arr.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    const pos = (s.length - 1) * q;
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return lo === hi ? s[lo] : s[lo] * (1 - (pos - lo)) + s[hi] * (pos - lo);
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function formatClock() {
    const d = new Date();
    return d.toLocaleString();
  }

  async function benchApi(path, options = {}) {
    const resp = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401) throw new Error('Not authenticated to supervisor (open and log into the main page first).');
    if (!resp.ok) throw new Error(data.detail || `Request failed (${resp.status})`);
    return data;
  }

  async function downloadFile(path, fallbackName) {
    const resp = await fetch(path);
    if (!resp.ok) { alert('Download failed (' + resp.status + ')'); return; }
    const blob = await resp.blob();
    const cd = resp.headers.get('Content-Disposition') || '';
    const m = cd.match(/filename="?([^";]+)"?/);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = m ? m[1] : fallbackName;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  function persistSyncQueue() {
    try { localStorage.setItem(SYNC_STORAGE_KEY, JSON.stringify(runner.pendingSync)); } catch {}
    updateSyncBar();
  }

  function updateSyncBar() {
    const bar = document.getElementById('bnSyncBar');
    if (!bar) return;
    const n = runner.pendingSync.length;
    bar.style.display = n ? 'flex' : 'none';
    const txt = document.getElementById('bnSyncText');
    if (txt) txt.textContent = n + ' case result(s) saved locally only (network/storage error during save). Click Retry sync to upload.';
  }

  async function flushSyncQueue() {
    if (!runner.pendingSync.length) { updateSyncBar(); return; }
    const remaining = [];
    for (const item of runner.pendingSync) {
      try {
        await benchApi(`/api/bench/runs/${item.runId}/cases/${item.caseId}`, { method: 'PUT', body: JSON.stringify(item.payload) });
      } catch {
        remaining.push(item);
      }
    }
    runner.pendingSync = remaining;
    persistSyncQueue();
  }

  async function saveCaseSafe(runId, caseId, payload) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await benchApi(`/api/bench/runs/${runId}/cases/${caseId}`, { method: 'PUT', body: JSON.stringify(payload) });
      } catch (e) {
        if (attempt === 0) await sleep(1000);
        else {
          runner.pendingSync = runner.pendingSync.filter(x => !(x.runId === runId && x.caseId === caseId));
          runner.pendingSync.push({ runId, caseId, payload });
          persistSyncQueue();
          return null;
        }
      }
    }
    return null;
  }

  function getUiStamp() {
    const el = document.querySelector('#tuningPanel strong');
    return el ? el.innerText.trim() : UI_STAMP_FALLBACK;
  }

  // ── Overlay markup & styles ──
  const css = `
    #vnmBenchOverlay { position: fixed; inset: 0; z-index: 2000; background: #0b1020; color: #e5e7eb; display: flex; flex-direction: column; font-size: 13px; overflow: hidden; }
    #vnmBenchOverlay.hidden { display: none !important; }
    .bn-topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 18px; background: #111827; border-bottom: 1px solid rgba(255,255,255,.12); flex-wrap: wrap; }
    .bn-tabs { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .bn-tabs button.active { background: #2563eb; border-color: #3b82f6; color: #fff; }
    #vnmBenchOverlay main { padding: 14px 18px; overflow-y: auto; flex: 1; }
    #vnmBenchOverlay .bn-card { background: #111827; border: 1px solid rgba(255,255,255,.12); border-radius: 10px; padding: 12px 14px; margin-bottom: 12px; }
    #vnmBenchOverlay label { display: inline-flex; align-items: center; gap: 6px; margin: 4px 10px 4px 0; font-size: 12px; }
    #vnmBenchOverlay input[type=text], #vnmBenchOverlay select, #vnmBenchOverlay input:not([type]) { background: #0f172a; color: #e5e7eb; border: 1px solid rgba(255,255,255,.18); border-radius: 6px; padding: 5px 8px; font-size: 12px; }
    .bn-table { width: 100%; border-collapse: collapse; font-size: 12px; }
    .bn-table th, .bn-table td { padding: 6px 8px; border-bottom: 1px solid rgba(255,255,255,.09); text-align: left; vertical-align: top; }
    .bn-table th { color: #9ca3af; font-weight: 600; }
    .bn-badge { display: inline-block; padding: 1px 6px; border-radius: 8px; font-size: 11px; background: rgba(59,130,246,.2); color: #93c5fd; margin-right: 4px; }
    .bn-badge.ok { background: rgba(34,197,94,.18); color: #86efac; }
    .bn-badge.warn { background: rgba(234,179,8,.18); color: #fde047; }
    .bn-badge.bad { background: rgba(239,68,68,.22); color: #fca5a5; }
    .bn-badge.muted { background: rgba(148,163,184,.18); color: #cbd5e1; }
    .bn-muted { color: #9ca3af; }
    .bn-kv { display: grid; grid-template-columns: 190px 1fr; gap: 4px 12px; font-size: 12px; }
    #bnStage { position: relative; width: 100%; max-width: 960px; height: 480px; background: #000; margin-top: 10px; border: 1px solid rgba(255,255,255,.15); }
    #bnStage.large { max-width: 100%; height: 68vh; }
    #bnVideo, #bnCanvas { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; background: #000; display: none; }
    pre.bn-pre { background: #0f172a; padding: 10px; border-radius: 8px; overflow: auto; max-height: 320px; font-size: 11px; }
  `;

  const overlayHtml = `
    <div class="bn-topbar">
      <div style="display:flex; align-items:center; gap:14px; flex-wrap:wrap;">
        <strong>vnm-native Bench Suite</strong>
        <span class="bn-muted" style="font-size:11px;">B1 · browser-clock probes · raw samples kept</span>
        <div class="bn-tabs">
          <button id="bnNavNew" class="active">New Run</button>
          <button id="bnNavHistory">History</button>
          <button id="bnNavCompare">Compare</button>
        </div>
      </div>
      <div style="display:flex; gap:8px;">
        <button id="bnMinBtn">Minimize (keeps running)</button>
        <button id="bnCloseBtn" class="danger">Close</button>
      </div>
    </div>
    <div id="bnSyncBar" style="display:none; align-items:center; justify-content:space-between; gap:10px; padding:8px 18px; background:#78350f; color:#fef3c7; font-size:12px;">
      <span id="bnSyncText"></span>
      <button id="bnSyncRetryBtn">Retry sync now</button>
    </div>
    <main>
      <div id="bnPageNew">
        <div class="bn-card">
          <strong>New benchmark run</strong> <span class="bn-muted" style="font-size:11px;">bench UI b1.5</span>
          <div style="margin-top:10px; display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:10px 20px;">
            <div>
              <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px;">Environment preset
                <select id="bnEnvPreset" style="width:100%;">
                  <option value="local">Local loopback</option>
                  <option value="intranet" selected>Intranet LAN</option>
                  <option value="remote">Remote WAN</option>
                </select>
              </label>
              <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px;">Run label
                <input id="bnLabel" type="text" style="width:100%;" placeholder="e.g. intranet-home-pc">
              </label>
              <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px;">Notes
                <input id="bnNotes" type="text" style="width:100%;" placeholder="optional notes (router, proxy, etc.)">
              </label>
            </div>
            <div>
              <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px;">Game
                <select id="bnGameSelect" style="width:100%;"></select>
              </label>
              <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px;">Scenario label
                <input id="bnScenarioLabel" type="text" value="menu" style="width:100%;">
              </label>
              <label><input type="checkbox" id="bnPauseScene" checked> Pause per session group to choose game scene</label><br>
              <label title="Uses Ren'Py's built-in RENPY_SKIP_SPLASHSCREEN=1 to bypass splashscreen labels (e.g. AC content warning) straight to main menu. Never skips game 'start'."><input type="checkbox" id="bnSkipSplash" checked> Skip splash/content warning (straight to main menu)</label>
            </div>
            <div>
              <div style="font-size:12px; margin-bottom:4px;">Battery preset</div>
              <select id="bnPreset" style="width:100%; margin-bottom:8px;">
                <option value="quick">Quick (video mode · 30 fps · 12 Mbps)</option>
                <option value="single">Single custom case</option>
                <option value="extended">Extended matrix</option>
              </select>
              <div>
                Res: <label><input type="checkbox" id="bnRes720" checked> 720p</label><label><input type="checkbox" id="bnRes1080" checked> 1080p</label>
              </div>
              <div>
                Mode: <label><input type="checkbox" id="bnModeVideo" checked> video</label><label><input type="checkbox" id="bnModeCanvas" class="bn-ext-only"> canvas</label>
              </div>
              <div class="bn-ext-wrap">
                FPS: <label><input type="checkbox" id="bnFps30" checked> 30</label><label><input type="checkbox" id="bnFps60"> 60</label>
                &nbsp; Bitrate: <label><input type="checkbox" id="bnBr4"> 4</label><label><input type="checkbox" id="bnBr12" checked> 12</label><label><input type="checkbox" id="bnBr20"> 20</label>
              </div>
            </div>
          </div>
          <div id="bnPlanPreview" class="bn-muted" style="margin-top:8px;"></div>
        </div>

        <div class="bn-card">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
            <strong>Preflight checks</strong>
            <div style="display:flex; gap:8px;">
              <button id="bnStopOthersBtn">Stop other sessions</button>
              <button id="bnRefreshPreBtn">Refresh checks</button>
            </div>
          </div>
          <div id="bnPreflightList" style="margin-top:8px;"></div>
        </div>

        <div class="bn-card">
          <button id="bnStartBtn" class="primary">Start battery</button>
          <span class="bn-muted" style="margin-left:10px; font-size:12px;">Browser tab must stay visible while running. Stream preview is muted locally (audio encode still runs).</span>
        </div>

        <div id="bnLiveCard" class="bn-card">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
            <strong id="bnLiveStatus">Idle — no battery running</strong>
            <div style="display:flex; gap:8px;">
              <button id="bnViewDoneRunBtn" style="display:none;">View results in History</button>
              <button id="bnEnlargeBtn">Enlarge preview</button>
              <button id="bnCancelBtn" class="danger" disabled>Cancel battery</button>
            </div>
          </div>
          <progress id="bnLiveProgress" value="0" max="100" style="width:100%; margin-top:10px;"></progress>
          <div id="bnLiveDetail" class="bn-muted" style="margin-top:6px; font-size:12px;"></div>
          <div id="bnPausePanel" class="bn-card hidden" style="border-color:#3b82f6; margin-top:10px;">
            <strong>Scene setup pause — game is live in preview below</strong>
            <p class="bn-muted" style="margin:6px 0; font-size:12px;">Move the mouse / click inside the preview below to navigate the game to the scene you want to measure. When ready, set the scenario label and click Continue. Pointer will be parked in the corner for measurement.</p>
            <label>Scenario label <input id="bnPauseScenario" type="text" value="menu"></label>
            <button id="bnContinueBtn" class="primary">Continue with this scene</button>
          </div>
          <div id="bnStage">
            <video id="bnVideo" autoplay playsinline muted></video>
            <canvas id="bnCanvas"></canvas>
          </div>
        </div>
      </div>

      <div id="bnPageHistory" style="display:none;">
        <div class="bn-card">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
            <strong>Saved runs <span id="bnHistCount" class="bn-muted"></span></strong>
            <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
              <select id="bnHistFilterPreset"><option value="">All env presets</option><option value="local">local</option><option value="intranet">intranet</option><option value="remote">remote</option></select>
              <input id="bnHistSearch" type="text" placeholder="Search label / notes…">
              <button id="bnHistRefreshBtn">Refresh</button>
              <label>Import JSON <input type="file" id="bnImportInput" accept=".json,application/json" style="max-width:200px;"></label>
              <button id="bnExportAllBtn">Export all JSON</button>
              <button id="bnExportCsvSelBtn">Export selected CSV</button>
              <button id="bnCompareSelBtn" class="primary">Compare selected (2–4)</button>
            </div>
          </div>
          <div id="bnHistoryTableWrap" style="overflow-x:auto; margin-top:10px;"></div>
        </div>
      </div>

      <div id="bnPageDetail" style="display:none;"></div>

      <div id="bnPageCompare" style="display:none;">
        <div class="bn-card">
          <strong>Compare runs</strong>
          <p class="bn-muted" style="font-size:12px; margin:6px 0;">Select 2–4 runs (first selected in list order is baseline). Deltas are only computed when both runs have matching metricKind and zero timeouts; timeout-degraded runs show n/a instead of misleading wins.</p>
          <div style="display:flex; gap:8px; margin-bottom:10px;">
            <button id="bnRunCompareBtn" class="primary">Compare selected</button>
            <button id="bnCompareClearBtn">Clear selection</button>
          </div>
          <div id="bnComparePickerWrap" style="max-height:220px; overflow-y:auto; margin-bottom:10px;"></div>
          <div id="bnCompareResult"></div>
        </div>
      </div>
    </main>
  `;

  const ui = {
    runs: [],
    compareIds: new Set(),
    currentDetailId: null,
    page: 'new',
  };

  function showPage(name) {
    ui.page = name;
    for (const [id, p] of [['bnPageNew', 'new'], ['bnPageHistory', 'history'], ['bnPageDetail', 'detail'], ['bnPageCompare', 'compare']]) {
      document.getElementById(id).style.display = p === name ? '' : 'none';
    }
    for (const [id, t] of [['bnNavNew', 'new'], ['bnNavHistory', 'history'], ['bnNavCompare', 'compare']]) {
      document.getElementById(id).classList.toggle('active', t === name || (name === 'detail' && t === 'history'));
    }
    if (name === 'history') loadHistory();
    if (name === 'compare') renderComparePicker();
  }

  function openBench() {
    const ov = document.getElementById('vnmBenchOverlay');
    ov.classList.remove('hidden');
    loadGamesIntoSelect();
    refreshPreflight();
    renderPlanPreview();
    if (ui.page === 'history') loadHistory();
  }

  function closeBench() {
    if (runner.active) {
      if (!confirm('Battery is still running. Cancel it and stop its game session? (Use Minimize instead to keep it running.)')) return;
      runner.cancel = true;
      if (runner.onPauseContinue) { const fn = runner.onPauseContinue; runner.onPauseContinue = null; fn(); }
    }
    document.getElementById('vnmBenchOverlay').classList.add('hidden');
  }

  async function loadGamesIntoSelect() {
    const sel = document.getElementById('bnGameSelect');
    const prev = sel.value;
    try {
      const data = await benchApi('/api/games');
      const items = (data.items || []).filter(g => g.ready !== false);
      sel.innerHTML = items.map(g => `<option value="${esc(g.id)}">${esc(g.title || g.id)}</option>`).join('');
      if (prev && items.some(g => g.id === prev)) sel.value = prev;
    } catch (e) {
      sel.innerHTML = `<option value="">${esc(e.message)}</option>`;
    }
  }

  function readMatrixSelection() {
    const preset = document.getElementById('bnPreset').value;
    const res = [];
    if (document.getElementById('bnRes720').checked) res.push('1280x720');
    if (document.getElementById('bnRes1080').checked) res.push('1920x1080');
    const cleanRes = res.length ? res : ['1280x720'];
    let fpsList, brList, modes;
    if (preset === 'quick') {
      fpsList = [30]; brList = [12]; modes = ['video'];
    } else {
      fpsList = [];
      if (document.getElementById('bnFps30').checked) fpsList.push(30);
      if (document.getElementById('bnFps60').checked) fpsList.push(60);
      brList = [];
      if (document.getElementById('bnBr4').checked) brList.push(4);
      if (document.getElementById('bnBr12').checked) brList.push(12);
      if (document.getElementById('bnBr20').checked) brList.push(20);
      modes = [];
      if (document.getElementById('bnModeVideo').checked) modes.push('video');
      if (document.getElementById('bnModeCanvas').checked) modes.push('canvas');
      if (!fpsList.length) fpsList = [30];
      if (!brList.length) brList = [12];
      if (!modes.length) modes = ['video'];
    }
    if (preset === 'single') {
      return [{ resolution: cleanRes[0], gameFps: fpsList[0], bitrateMbps: brList[0], modes: [modes[0]] }];
    }
    const groups = [];
    for (const r of cleanRes) {
      for (const f of fpsList) {
        for (const b of brList) groups.push({ resolution: r, gameFps: f, bitrateMbps: b, modes });
      }
    }
    return groups;
  }

  function applyPresetUI() {
    const p = document.getElementById('bnPreset').value;
    const isQuick = p === 'quick';
    const canvasChk = document.getElementById('bnModeCanvas');
    if (isQuick) {
      canvasChk.checked = false;
      document.getElementById('bnFps30').checked = true;
      document.getElementById('bnFps60').checked = false;
      document.getElementById('bnBr4').checked = false;
      document.getElementById('bnBr12').checked = true;
      document.getElementById('bnBr20').checked = false;
    }
    canvasChk.disabled = isQuick;
    for (const id of ['bnFps30', 'bnFps60', 'bnBr4', 'bnBr12', 'bnBr20']) {
      document.getElementById(id).disabled = isQuick;
    }
    canvasChk.closest('label').style.opacity = isQuick ? '0.45' : '1';
    const extWrap = document.querySelector('.bn-ext-wrap');
    if (extWrap) extWrap.style.opacity = isQuick ? '0.45' : '1';
    renderPlanPreview();
  }

  function renderPlanPreview() {
    const groups = readMatrixSelection();
    const caseCount = groups.reduce((n, g) => n + g.modes.length, 0);
    const estMin = ((groups.length * 55 + caseCount * 12) / 60).toFixed(1);
    const combos = groups.map(g => `${g.resolution} ${g.modes.join('+')} ${g.gameFps}fps ${g.bitrateMbps}Mbps`).join('; ');
    document.getElementById('bnPlanPreview').textContent =
      `Plan: ${groups.length} session group(s), ${caseCount} case(s) · est. ~${estMin} min · ${combos} (wsPing 20+2 warmup + stream tail 24 per case).`;
  }

  async function refreshPreflight() {
    const list = document.getElementById('bnPreflightList');
    const items = [];
    const vis = !document.hidden;
    items.push({ ok: vis, text: `Browser tab visible: ${vis ? 'yes' : 'NO — keep tab focused during run'}` });
    const sc = !!window.isSecureContext;
    const mstp = typeof MediaStreamTrackProcessor !== 'undefined';
    items.push({ ok: sc && mstp ? true : 'warn', text: `Secure context: ${sc} · MediaStreamTrackProcessor (canvas mode): ${mstp ? 'available' : 'unavailable (canvas cases auto-skip on plain HTTP LAN)'}` });
    const t0 = performance.now();
    try {
      const h = await fetch('/api/health').then(r => r.json());
      const ms = (performance.now() - t0).toFixed(1);
      items.push({ ok: h.status === 'ok', text: `Supervisor reachable: ${esc(h.project || '')} · HTTP health round trip ${ms} ms · ICE servers configured: ${(h.iceServers || []).length}` });
    } catch (e) {
      items.push({ ok: false, text: 'Supervisor /api/health failed: ' + esc(e.message) });
    }
    try {
      const s = await benchApi('/api/sessions');
      const active = (s.items || []).filter(x => x.status !== 'stopped');
      items.push({ ok: active.length === 0 ? true : 'warn', text: `Other active game sessions right now: ${active.length} (cleanest results run with 0)` });
    } catch (e) {
      items.push({ ok: false, text: 'Could not list sessions: ' + esc(e.message) });
    }
    const playerOpen = typeof window.currentPlayerId !== 'undefined' && window.currentPlayerId;
    items.push({ ok: playerOpen ? 'warn' : true, text: playerOpen ? 'Player window is open — starting a battery will close the player stream first (containers are isolated).' : 'Main player window not open.' });
    list.innerHTML = items.map(i => {
      const cls = i.ok === true ? 'ok' : (i.ok === 'warn' ? 'warn' : 'bad');
      return `<div style="margin:3px 0;"><span class="bn-badge ${cls}">${i.ok === true ? 'OK' : (i.ok === 'warn' ? 'NOTE' : 'ISSUE')}</span> ${i.text}</div>`;
    }).join('');
  }

  // ── Stream / probe plumbing ──

  function localCanvasStop() {
    runner.canvasPumpActive = false;
    if (runner.canvasReader) { try { runner.canvasReader.cancel().catch(() => {}); } catch {} runner.canvasReader = null; }
    if (runner.canvasPending) { try { runner.canvasPending.close(); } catch {} runner.canvasPending = null; }
  }

  const drawMc = new MessageChannel();
  drawMc.port1.onmessage = () => {
    runner.canvasDrawScheduled = false;
    const f = runner.canvasPending;
    runner.canvasPending = null;
    if (!f) return;
    try {
      const c = document.getElementById('bnCanvas');
      const fw = f.displayWidth || f.codedWidth, fh = f.displayHeight || f.codedHeight;
      if (c.width !== fw || c.height !== fh) { c.width = fw; c.height = fh; }
      c.getContext('2d').drawImage(f, 0, 0);
      runner.canvasDrawn++;
    } catch {} finally {
      try { f.close(); } catch {}
    }
  };
  drawMc.port1.start();

  function startLocalCanvas(track) {
    localCanvasStop();
    if (typeof MediaStreamTrackProcessor === 'undefined' || !track) return false;
    try {
      const processor = new MediaStreamTrackProcessor({ track });
      const reader = processor.readable.getReader();
      runner.canvasReader = reader;
      runner.canvasPumpActive = true;
      (async () => {
        try {
          while (runner.canvasPumpActive) {
            const { value: frame, done } = await reader.read();
            if (done || !frame) break;
            if (!runner.canvasPumpActive) { try { frame.close(); } catch {} break; }
            if (runner.canvasPending) { runner.canvasDropped++; try { runner.canvasPending.close(); } catch {} }
            runner.canvasPending = frame;
            if (!runner.canvasDrawScheduled) { runner.canvasDrawScheduled = true; drawMc.port2.postMessage(0); }
          }
        } catch {}
      })();
      return true;
    } catch { return false; }
  }

  function disconnectBenchStream() {
    localCanvasStop();
    if (runner.ws) { try { runner.ws.onmessage = null; runner.ws.close(); } catch {} runner.ws = null; }
    if (runner.pc) { try { runner.pc.close(); } catch {} runner.pc = null; }
    const v = document.getElementById('bnVideo');
    const c = document.getElementById('bnCanvas');
    v.srcObject = null; v.style.display = 'none';
    c.style.display = 'none';
    c.getContext('2d').clearRect(0, 0, c.width, c.height);
    runner.mediaStream = null;
    runner.videoTrack = null;
    runner.hello = null;
    for (const [, p] of runner.pendingPongs) { clearTimeout(p.timer); p.resolve(null); }
    runner.pendingPongs.clear();
    runner.pendingXTail = null;
    runner.benchAckWaiters = {};
    runner.benchStageWaiters = {};
  }

  function activeBenchSurface() {
    if (runner.renderMode === 'canvas') {
      const c = document.getElementById('bnCanvas');
      return { el: c, w: c.width || 1280, h: c.height || 720 };
    }
    const v = document.getElementById('bnVideo');
    return { el: v, w: v.videoWidth || 1280, h: v.videoHeight || 720 };
  }

  async function connectBenchStream(sessionId, renderMode) {
    disconnectBenchStream();
    runner.renderMode = renderMode;
    const v = document.getElementById('bnVideo');
    const c = document.getElementById('bnCanvas');
    v.style.display = renderMode === 'video' ? 'block' : 'none';
    c.style.display = renderMode === 'canvas' ? 'block' : 'none';
    v.muted = true;

    const iceServers = (window.__vnmIceServers || runner.iceServers || []);
    const pc = new RTCPeerConnection({ iceServers });
    runner.pc = pc;
    const mediaStream = new MediaStream();
    runner.mediaStream = mediaStream;
    if (renderMode === 'video') v.srcObject = mediaStream;

    pc.ontrack = e => {
      if (!mediaStream.getTracks().includes(e.track)) mediaStream.addTrack(e.track);
      if (e.track.kind === 'video') {
        runner.videoTrack = e.track;
        if (renderMode === 'canvas') startLocalCanvas(e.track);
      }
    };
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });

    const wsProto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${wsProto}://${location.host}/api/sessions/${sessionId}/webrtc`);
    runner.ws = ws;

    ws.onmessage = async ev => {
      if (runner.pc !== pc) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'answer' && msg.sdp) {
        try { await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp }); } catch (err) { console.error('bench setRemoteDescription failed', err); }
        return;
      }
      if (msg.type === 'ice' && msg.candidate) {
        try { await pc.addIceCandidate(msg.candidate); } catch {}
        return;
      }
      if (msg.type === 'hello') { runner.hello = msg; return; }
      if (msg.type === 'pong') {
        const key = `${msg.runToken}:${msg.seq}`;
        const p = runner.pendingPongs.get(key);
        if (!p) { runner.orphanPongs = (runner.orphanPongs || 0) + 1; return; }
        runner.pendingPongs.delete(key);
        clearTimeout(p.timer);
        p.resolve({ ok: true, ms: performance.now() - p.tSend });
        return;
      }
      if (msg.type === 'bench-ack') {
        if (msg.stage === 'start' || msg.stage === 'stop') {
          const w = runner.benchStageWaiters[msg.stage];
          if (w) { clearTimeout(w.timer); runner.benchStageWaiters[msg.stage] = null; w.resolve(msg); }
          return;
        }
        if (msg.stage === 'ping') {
          runner.benchAcks[msg.seq] = { t: performance.now(), drawMs: msg.drawMs };
          const w = runner.benchAckWaiters[msg.seq];
          if (w) { delete runner.benchAckWaiters[msg.seq]; w(msg); }
        }
      }
    };

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WebSocket signaling open timed out (15s).')), 15000);
      ws.onopen = () => { clearTimeout(t); resolve(); };
      ws.onerror = () => { clearTimeout(t); reject(new Error('WebSocket signaling error.')); };
      ws.onclose = ev => { clearTimeout(t); reject(new Error('WebSocket closed early (code ' + ev.code + ').')); };
    });
    if (runner.ws !== ws) throw new Error('Stream superseded.');

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (pc.iceGatheringState !== 'complete') {
      await new Promise(resolve => {
        const t = setTimeout(resolve, 4000);
        const check = () => {
          if (pc.iceGatheringState === 'complete') { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', check); resolve(); }
        };
        pc.addEventListener('icegatheringstatechange', check);
        check();
      });
    }
    ws.send(JSON.stringify({ type: 'offer', sdp: pc.localDescription.sdp }));

    const t0 = performance.now();
    await new Promise((resolve, reject) => {
      const timer = setInterval(() => {
        const connected = pc.connectionState === 'connected';
        const ready = renderMode === 'video' ? v.videoWidth > 0 : c.width > 0;
        if (connected && ready && runner.hello) { clearInterval(timer); resolve(); }
        else if (pc.connectionState === 'failed' || performance.now() - t0 > 90000) {
          clearInterval(timer);
          reject(new Error('WebRTC stream failed to reach connected+playing state within 90s (state=' + pc.connectionState + ').'));
        }
      }, 200);
    });
  }

  function wsSend(obj) {
    if (runner.ws && runner.ws.readyState === WebSocket.OPEN) runner.ws.send(JSON.stringify(obj));
  }

  async function runWsPing(runToken, count, warmupCount, timeoutMs) {
    const out = [];
    for (let i = 1; i <= warmupCount + count; i++) {
      if (runner.cancel || document.hidden) break;
      const warmup = i <= warmupCount;
      const seq = runner.pingSeq++;
      const key = `${runToken}:${seq}`;
      const t0 = performance.now();
      const p = new Promise(resolve => {
        const timer = setTimeout(() => { runner.pendingPongs.delete(key); resolve({ ok: false, timedOut: true, ms: null }); }, timeoutMs);
        runner.pendingPongs.set(key, { tSend: t0, timer, resolve });
      });
      wsSend({ type: 'ping', runToken, seq });
      const res = await p;
      out.push({ seq, warmup, ok: !!res && res.ok, timedOut: !!(res && res.timedOut), ms: res && res.ok ? +res.ms.toFixed(2) : null });
      const spent = performance.now() - t0;
      if (spent < 150) await sleep(150 - spent);
    }
    return out;
  }

  function sendBenchStage(stage, timeoutMs = 4000) {
    const typeMap = { start: 'bench-start', stop: 'bench-stop' };
    return new Promise(resolve => {
      const timer = setTimeout(() => { runner.benchStageWaiters[stage] = null; resolve(null); }, timeoutMs);
      runner.benchStageWaiters[stage] = { resolve, timer };
      wsSend({ type: typeMap[stage] });
    });
  }

  async function waitForGameVisualsReady(timeoutMs = 120000) {
    // Precondition gate ONLY (never used as a latency sample): sample mean luma of decoded
    // frames on a tiny offscreen canvas. Black Ren'Py boot frames sit near luma 0-3; an actual
    // game menu/scene is well above 12. Requires 3 consecutive non-black samples (~1.2s).
    const t0 = performance.now();
    const probeCanvas = document.createElement('canvas');
    probeCanvas.width = 32; probeCanvas.height = 18;
    const ctx = probeCanvas.getContext('2d', { willReadFrequently: true });
    let brightStreak = 0;
    let lastLuma = 0;
    let checks = 0;
    while (performance.now() - t0 < timeoutMs) {
      if (runner.cancel) return { ready: false, cancelled: true, waitMs: Math.round(performance.now() - t0) };
      await sleep(400);
      checks++;
      const isCanvas = runner.renderMode === 'canvas';
      const src = isCanvas ? document.getElementById('bnCanvas') : document.getElementById('bnVideo');
      const w = isCanvas ? src.width : src.videoWidth;
      const h = isCanvas ? src.height : src.videoHeight;
      if (w > 0 && h > 0) {
        try {
          ctx.drawImage(src, 0, 0, 32, 18);
          const d = ctx.getImageData(0, 0, 32, 18).data;
          let sum = 0;
          for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
          lastLuma = sum / (d.length / 4);
          brightStreak = lastLuma > 12 ? brightStreak + 1 : 0;
        } catch { brightStreak = 0; }
      }
      if (brightStreak >= 3) {
        return { ready: true, waitMs: Math.round(performance.now() - t0), meanLuma: +lastLuma.toFixed(1), checks };
      }
      if (checks % 5 === 0) {
        setLiveStatus(`Waiting for game graphics on screen (mean luma ${lastLuma.toFixed(1)}, waited ${((performance.now() - t0) / 1000).toFixed(0)}s)…`, 'booting-visuals');
      }
    }
    return { ready: false, timeout: true, waitMs: Math.round(performance.now() - t0), meanLuma: +lastLuma.toFixed(1), checks };
  }

  async function runXTail(count, timeoutMs, metricKind) {
    const out = [];
    const video = document.getElementById('bnVideo');
    const canvas = document.getElementById('bnCanvas');
    const isCanvas = metricKind === 'xToCanvasDraw';
    const srcEl = isCanvas ? canvas : video;
    const srcWidth = () => (isCanvas ? canvas.width : video.videoWidth) || 0;

    const cv = document.createElement('canvas');
    cv.width = 16; cv.height = 16;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    let lastLum = null;
    let loopActive = true;
    const tStart = performance.now();

    function tick() {
      if (!loopActive) return;
      try {
        const s = Math.min(48, srcWidth() || 1280);
        ctx.drawImage(srcEl, 0, 0, s, s, 0, 0, 16, 16);
        const d = ctx.getImageData(0, 0, 16, 16).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 16) sum += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
        lastLum = sum / (d.length / 16);
        const p = runner.pendingXTail;
        if (p) {
          const ok = p.want === 1 ? lastLum > 150 : lastLum < 105;
          if (ok && performance.now() >= p.tSend) { runner.pendingXTail = null; p.resolve(performance.now() - p.tSend); }
        }
      } catch {}
      if (loopActive) {
        if (isCanvas) setTimeout(tick, 4);
        else if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(tick);
        else setTimeout(tick, 16);
      }
    }
    if (!isCanvas && video.requestVideoFrameCallback) video.requestVideoFrameCallback(tick);
    else setTimeout(tick, isCanvas ? 4 : 16);

    try {
      const started = await sendBenchStage('start', 4000);
      if (!started) throw new Error('Server did not acknowledge bench-start.');
      const warmT = performance.now();
      while ((lastLum === null || lastLum <= 150) && performance.now() - warmT < 4000 && !runner.cancel) await sleep(25);
      if (lastLum === null || lastLum <= 150) throw new Error('Probe window never became visible on stream (lastLum=' + lastLum + ').');
      await sleep(300);

      for (let i = 1; i <= count; i++) {
        if (runner.cancel || document.hidden) break;
        const want = i % 2 === 1 ? 0 : 1;
        await sleep(80);
        const seq = i; // matches server bench-ping seq semantics
        delete runner.benchAcks[seq];
        const tSend = performance.now();
        const g2gP = new Promise(res => { runner.pendingXTail = { want, tSend, resolve: res }; });
        const ackP = new Promise(res => { runner.benchAckWaiters[seq] = res; });
        wsSend({ type: 'bench-ping', want, seq });
        const g2g = await Promise.race([g2gP, sleep(timeoutMs).then(() => null)]);
        if (runner.pendingXTail) runner.pendingXTail = null;
        await Promise.race([ackP, sleep(50)]);
        const ack = runner.benchAcks[seq];
        out.push({
          seq,
          want,
          metricKind,
          ok: g2g !== null,
          timedOut: g2g === null,
          ms: g2g !== null ? +g2g.toFixed(2) : null,
          wsAckMs: ack ? +(ack.t - tSend).toFixed(2) : null,
          serverDrawMs: ack && ack.drawMs !== undefined ? +Number(ack.drawMs).toFixed(2) : null,
        });
        document.getElementById('bnLiveDetail').textContent = `Stream-latency probe: sample ${out.length}/${count} (last ${g2g !== null ? g2g.toFixed(1) + ' ms' : 'timeout'})`;
      }
      await sendBenchStage('stop', 1500);
    } finally {
      loopActive = false;
      runner.pendingXTail = null;
      try { wsSend({ type: 'bench-stop' }); } catch {}
    }
    return out;
  }

  function readIceAndStats(stats) {
    let v = null, pair = null;
    const byId = {};
    stats.forEach(s => { byId[s.id] = s; });
    stats.forEach(s => {
      if (s.type === 'inbound-rtp') {
        const kind = s.kind || s.mediaType;
        if (kind === 'video' || s.decoderImplementation) v = s;
      }
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && s.nominated) pair = s;
    });
    const loc = pair && byId[pair.localCandidateId];
    const rem = pair && byId[pair.remoteCandidateId];
    return {
      v, pair,
      locType: loc ? loc.candidateType : null,
      remType: rem ? rem.candidateType : null,
      rttMs: pair && pair.currentRoundTripTime !== undefined ? pair.currentRoundTripTime * 1000 : null,
    };
  }

  async function collectIceDiagnostics(pc) {
    if (!pc) return null;
    try {
      const stats = await pc.getStats();
      const byId = {};
      stats.forEach(s => { byId[s.id] = s; });
      const candidates = [];
      const pairs = [];
      stats.forEach(s => {
        if (s.type === 'local-candidate' || s.type === 'remote-candidate') {
          candidates.push({ kind: s.type === 'local-candidate' ? 'local' : 'remote', type: s.candidateType, protocol: s.protocol, address: s.address || s.ip || null, port: s.port });
        }
        if (s.type === 'candidate-pair') {
          const l = byId[s.localCandidateId] || {}, r = byId[s.remoteCandidateId] || {};
          pairs.push({
            state: s.state, nominated: !!s.nominated,
            local: `${l.address || l.ip || '?'}:${l.port ?? '?'}`,
            remote: `${r.address || r.ip || '?'}:${r.port ?? '?'}`,
            requestsSent: s.requestsSent, responsesReceived: s.responsesReceived,
          });
        }
      });
      return {
        connectionState: pc.connectionState, iceConnectionState: pc.iceConnectionState, iceGatheringState: pc.iceGatheringState,
        remoteDescriptionSet: !!pc.remoteDescription, candidates, pairs,
      };
    } catch (e) { return { error: String(e) }; }
  }

  async function snapshotStats(pc) {
    try { return readIceAndStats(await pc.getStats()); } catch { return { v: null, rttMs: null, locType: null, remType: null }; }
  }

  function computeStreamHealth(s0, s1, dtMs, extraIceRtts, staleDropStart) {
    const h = { avgFps: null, avgMbps: null, jbDelayMs: null, decodeMs: null, droppedDelta: null, freezeDelta: null, pliDelta: null, staleDroppedDelta: null };
    const dt = Math.max(0.001, dtMs / 1000);
    if (s0 && s1 && s0.v && s1.v) {
      const v0 = s0.v, v1 = s1.v;
      const dFrames = (v1.framesDecoded || 0) - (v0.framesDecoded || 0);
      const dEmit = (v1.jitterBufferEmittedCount || 0) - (v0.jitterBufferEmittedCount || 0);
      h.avgFps = +(dFrames / dt).toFixed(1);
      h.avgMbps = +(8 * ((v1.bytesReceived || 0) - (v0.bytesReceived || 0)) / dt / 1e6).toFixed(2);
      h.jbDelayMs = dEmit > 0 ? +(((v1.jitterBufferDelay || 0) - (v0.jitterBufferDelay || 0)) / dEmit * 1000).toFixed(1) : null;
      h.decodeMs = dFrames > 0 ? +(((v1.totalDecodeTime || 0) - (v0.totalDecodeTime || 0)) / dFrames * 1000).toFixed(2) : null;
      h.droppedDelta = (v1.framesDropped || 0) - (v0.framesDropped || 0);
      h.freezeDelta = (v1.freezeCount || 0) - (v0.freezeCount || 0);
      h.pliDelta = (v1.pliCount || 0) - (v0.pliCount || 0);
    }
    if (staleDropStart !== null && staleDropStart !== undefined && runner.renderMode === 'canvas') {
      h.staleDroppedDelta = runner.canvasDropped - staleDropStart;
    }
    return h;
  }

  async function waitForVisibleTab() {
    if (!document.hidden) return true;
    setLiveStatus('Paused — browser tab is hidden (Chrome throttles timers). Return to this tab to continue.', 'Tab hidden');
    while (document.hidden) {
      if (runner.cancel) return false;
      await sleep(500);
    }
    await sleep(1500);
    return !runner.cancel;
  }

  function setLiveStatus(text, phaseText) {
    runner.phase = phaseText || runner.phase;
    document.getElementById('bnLiveStatus').textContent = text;
  }

  function updateProgress() {
    const p = document.getElementById('bnLiveProgress');
    p.max = runner.totalCases || 1;
    p.value = runner.doneCases || 0;
  }

  function scenarioKeyPart(label) {
    return String(label || 'scene').trim().replace(/\s+/g, '_') || 'scene';
  }

  async function waitForSessionRunning(sessionId, timeoutMs = 180000) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeoutMs) {
      if (runner.cancel) throw new Error('cancelled');
      const data = await benchApi('/api/sessions');
      const item = (data.items || []).find(x => x.id === sessionId);
      if (item && item.status === 'running') return item;
      if (item && (item.status === 'error' || item.status === 'exited')) {
        throw new Error('Game session exited before running (status=' + item.status + '): ' + (item.error || item.gameExitCode || ''));
      }
      await sleep(1000);
    }
    throw new Error('Session did not reach running status within timeout.');
  }

  async function getPublicSession(sessionId) {
    try {
      const data = await benchApi('/api/sessions');
      return (data.items || []).find(x => x.id === sessionId) || null;
    } catch { return null; }
  }

  function buildEnvironment() {
    const envInfo = {
      pageUrl: location.origin + location.pathname,
      protocol: location.protocol,
      userAgent: navigator.userAgent,
      secureContext: !!window.isSecureContext,
      canvasModeSupported: typeof MediaStreamTrackProcessor !== 'undefined',
      clientViewport: [window.innerWidth, window.innerHeight],
      uiBuildStamp: getUiStamp(),
    };
    return envInfo;
  }

  async function measureDisplayRefreshHz() {
    return await new Promise(resolve => {
      const deltas = [];
      let last = performance.now(), n = 0;
      function step(t) {
        deltas.push(t - last); last = t;
        if (++n >= 30 || performance.now() - last > 3000) {
          const sorted = deltas.filter(d => d > 1).sort((a, b) => a - b);
          const med = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 16.7;
          resolve(Math.round(1000 / med));
        } else requestAnimationFrame(step);
      }
      requestAnimationFrame(step);
      setTimeout(() => resolve(60), 3000);
    });
  }

  // Forward manual navigation during scene pause preview only.
  function bindPreviewNavigation() {
    const stage = document.getElementById('bnStage');
    function normPos(e) {
      const s = activeBenchSurface();
      const r = s.el.getBoundingClientRect();
      const scale = Math.min(r.width / s.w, r.height / s.h) || 1;
      const dw = s.w * scale, dh = s.h * scale;
      const ox = r.left + (r.width - dw) / 2, oy = r.top + (r.height - dh) / 2;
      return { nx: Math.min(1, Math.max(0, (e.clientX - ox) / dw)), ny: Math.min(1, Math.max(0, (e.clientY - oy) / dh)) };
    }
    stage.addEventListener('mousemove', e => { if (runner.phase === 'scene-pause' && !runner.activeMeasured) wsSend({ type: 'input', event: { kind: 'mousemove', ...normPos(e) } }); });
    stage.addEventListener('mousedown', e => {
      if (runner.phase !== 'scene-pause') return;
      e.preventDefault();
      const b = e.button === 0 ? 1 : e.button === 1 ? 2 : 3;
      wsSend({ type: 'input', event: { kind: 'mousemove', ...normPos(e) } });
      wsSend({ type: 'input', event: { kind: 'mousedown', button: b, ...normPos(e) } });
    });
    stage.addEventListener('mouseup', e => {
      if (runner.phase !== 'scene-pause') return;
      e.preventDefault();
      const b = e.button === 0 ? 1 : e.button === 1 ? 2 : 3;
      wsSend({ type: 'input', event: { kind: 'mouseup', button: b, ...normPos(e) } });
    });
    stage.addEventListener('contextmenu', e => { if (runner.phase === 'scene-pause') e.preventDefault(); });
    stage.addEventListener('wheel', e => { if (runner.phase === 'scene-pause') { e.preventDefault(); wsSend({ type: 'input', event: { kind: 'wheel', deltaY: e.deltaY } }); } }, { passive: false });
    window.addEventListener('keydown', e => {
      if (runner.phase !== 'scene-pause' || e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
      e.preventDefault(); wsSend({ type: 'input', event: { kind: 'keydown', key: e.key } });
    });
    window.addEventListener('keyup', e => {
      if (runner.phase !== 'scene-pause' || e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
      e.preventDefault(); wsSend({ type: 'input', event: { kind: 'keyup', key: e.key } });
    });
  }

  async function startBattery(opts) {
    opts = opts || {};
    if (runner.active) { alert('A battery is already running.'); return null; }
    await flushSyncQueue();

    // Close main player stream so its single-peer WS never steals from bench stream.
    if (typeof window.stopWebRTC === 'function') { try { window.stopWebRTC(); } catch {} }
    if (typeof window.closePlayer === 'function') {
      const pv = document.getElementById('playerView');
      if (pv && !pv.classList.contains('hidden')) { try { window.closePlayer(); } catch {} }
    }

    try {
      const health = await fetch('/api/health').then(r => r.json()).catch(() => ({}));
      runner.iceServers = window.__vnmIceServers || health.iceServers || [];
    } catch { runner.iceServers = []; }

    const hz = await measureDisplayRefreshHz();
    if (!opts.gameId && !document.getElementById('bnGameSelect').options.length) await loadGamesIntoSelect();
    const groups = opts.groups || readMatrixSelection();
    const totalCaseSlots = groups.reduce((n, g) => n + g.modes.length, 0);

    const runRecord = await benchApi('/api/bench/runs', {
      method: 'POST',
      body: JSON.stringify({
        label: opts.label || (document.getElementById('bnLabel').value.trim() || `${opts.envPreset || 'custom'}-bench-${new Date().toISOString().slice(0, 16)}`),
        envPreset: opts.envPreset || document.getElementById('bnEnvPreset').value,
        gameId: opts.gameId || document.getElementById('bnGameSelect').value,
        notes: opts.notes !== undefined ? opts.notes : document.getElementById('bnNotes').value.trim(),
        parentRunId: opts.parentRunId || null,
        uiBuildStamp: getUiStamp(),
        subjective: opts.feel ? { feel: opts.feel, note: opts.feelNote || null } : { feel: null, note: null },
        environment: { ...buildEnvironment(), displayRefreshHz: hz },
      }),
    });

    runner.active = true;
    runner.cancel = false;
    runner.runId = runRecord.id;
    runner.runToken = runRecord.runToken;
    runner.caseCounter = 0;
    runner.orderCounter = 0;
    runner.doneCases = 0;
    runner.totalCases = totalCaseSlots;
    runner.lastRunId = null;
    document.getElementById('bnLiveCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    document.getElementById('bnViewDoneRunBtn').style.display = 'none';
    document.getElementById('bnCancelBtn').disabled = false;
    updateProgress();

    const gameId = opts.gameId || document.getElementById('bnGameSelect').value;
    const pauseScene = opts.pauseScene !== undefined ? opts.pauseScene : document.getElementById('bnPauseScene').checked;
    const skipSplash = opts.skipSplash !== undefined ? opts.skipSplash : document.getElementById('bnSkipSplash').checked;
    const baseScenario = opts.scenarioLabel || document.getElementById('bnScenarioLabel').value || 'scene';
    const wsPingCount = opts.wsPingCount || 20;
    const xTailCount = opts.xTailCount || 24;
    const wsPingTimeoutMs = opts.wsPingTimeoutMs || 1000;
    const xTailTimeoutMs = opts.xTailTimeoutMs || 2500;

    let finalStatus = 'done';
    let failGroupErrors = 0;

    try {
      for (let gi = 0; gi < groups.length; gi++) {
        if (runner.cancel) { finalStatus = 'cancelled'; break; }
        if (!(await waitForVisibleTab())) { finalStatus = 'cancelled'; break; }
        const group = groups[gi];
        const gScenarioInit = opts.scenarioLabel || baseScenario;
        setLiveStatus(`Launching session group ${gi + 1}/${groups.length}: ${group.resolution} · ${group.gameFps} fps · ${group.bitrateMbps} Mbps`, `launching-${gi}`);
        document.getElementById('bnLiveDetail').textContent = `Creating game container for ${gameId}…`;
        updateProgress();

        let session = null;
        let createToRunningMs = null;
        let pubSess = null;
        try {
          const tCreate = performance.now();
          session = await benchApi('/api/sessions', {
            method: 'POST',
            body: JSON.stringify({ gameId, mode: 'webrtc', resolution: group.resolution, bitrateMbps: group.bitrateMbps, gameFps: group.gameFps, skipSplash }),
          });
          runner.sessionId = session.id;
          setLiveStatus(`Waiting for game boot (group ${gi + 1}/${groups.length}, session ${session.id})…`, 'booting');
          await waitForSessionRunning(session.id, 180000);
          createToRunningMs = Math.round(performance.now() - tCreate);
          runner.sessionId = session.id;
        } catch (err) {
          if (runner.cancel || String(err.message) === 'cancelled') { finalStatus = 'cancelled'; }
          else { failGroupErrors++; }
          if (finalStatus !== 'cancelled') {
            for (const rm of group.modes) {
              const caseId = `c-${++runner.caseCounter}-${Math.random().toString(36).slice(2, 6)}`;
              await saveCaseSafe(runRecord.id, caseId, {
                caseKey: `${group.resolution}|${rm}|fps${group.gameFps}|br${group.bitrateMbps}|scenario:${scenarioKeyPart(gScenarioInit)}`,
                orderIndex: runner.orderCounter++, scenarioLabel: gScenarioInit, status: 'error',
                error: 'Session launch failed: ' + String(err.message || err),
                config: { resolution: group.resolution, renderMode: rm, gameFps: group.gameFps, bitrateMbps: group.bitrateMbps },
                rawMetrics: {},
              });
              runner.doneCases++; updateProgress();
            }
          }
          if (session && session.id) await safeStopSession(session.id);
          runner.sessionId = null;
          if (finalStatus === 'cancelled') break;
          continue;
        }

        let groupScenario = gScenarioInit;
        let pausedForGroup = false;

        for (const renderMode of group.modes) {
          if (runner.cancel) { finalStatus = 'cancelled'; break; }

          // Explicit secure-context skip for canvas: record skip rather than silent fallback.
          if (renderMode === 'canvas' && (typeof MediaStreamTrackProcessor === 'undefined')) {
            const caseId = `c-${++runner.caseCounter}-${Math.random().toString(36).slice(2, 6)}`;
            await saveCaseSafe(runRecord.id, caseId, {
              caseKey: `${group.resolution}|canvas|fps${group.gameFps}|br${group.bitrateMbps}|scenario:${scenarioKeyPart(groupScenario)}`,
              orderIndex: runner.orderCounter++, scenarioLabel: groupScenario, status: 'skipped',
              skipReason: 'canvas mode requires secure context with MediaStreamTrackProcessor (use HTTPS or localhost)',
              config: { resolution: group.resolution, renderMode, gameFps: group.gameFps, bitrateMbps: group.bitrateMbps },
              rawMetrics: {},
            });
            runner.doneCases++; updateProgress();
            continue;
          }

          setLiveStatus(`Connecting bench stream (${group.resolution} · ${renderMode})…`, 'connecting');
          try {
            await connectBenchStream(session.id, renderMode);
          } catch (err) {
            const caseId = `c-${++runner.caseCounter}-${Math.random().toString(36).slice(2, 6)}`;
            const diag = await collectIceDiagnostics(runner.pc);
            let errPub = null;
            try { errPub = await getPublicSession(session.id); } catch {}
            document.getElementById('bnLiveDetail').textContent = `Connect failed (${session.id}, hostUdpPort ${errPub && errPub.hostUdpPort}): ${err.message || err}`;
            await saveCaseSafe(runRecord.id, caseId, {
              caseKey: `${group.resolution}|${renderMode}|fps${group.gameFps}|br${group.bitrateMbps}|scenario:${scenarioKeyPart(groupScenario)}`,
              orderIndex: runner.orderCounter++, scenarioLabel: groupScenario, status: 'error',
              error: 'Stream connection failed: ' + String(err.message || err),
              config: { resolution: group.resolution, renderMode, gameFps: group.gameFps, bitrateMbps: group.bitrateMbps },
              sessionInfo: { sessionId: session.id, hostUdpPort: errPub ? errPub.hostUdpPort : null, advertiseIp: errPub ? errPub.advertiseIp : null },
              network: { iceDiagnostics: diag },
              rawMetrics: {},
            });
            runner.doneCases++; updateProgress();
            continue;
          }

          pubSess = await getPublicSession(session.id);

          // Wait until real non-black game graphics are decoded and on screen (not just black boot frames).
          setLiveStatus(`Waiting for game graphics on screen (${group.resolution} · ${renderMode})…`, 'booting-visuals');
          const visualReady = await waitForGameVisualsReady(opts.visualReadyTimeoutMs || 120000);
          if (visualReady.cancelled || runner.cancel) { finalStatus = 'cancelled'; disconnectBenchStream(); break; }

          // Pause for manual scene setup once per session group (before first render mode).
          if (pauseScene && !pausedForGroup) {
            pausedForGroup = true;
            groupScenario = await promptScenePause(groupScenario);
            if (runner.cancel) { finalStatus = 'cancelled'; disconnectBenchStream(); break; }
          }

          // Re-park cursor in corner before measurements.
          wsSend({ type: 'input', event: { kind: 'mousemove', nx: 0.02, ny: 0.02 } });
          const settleMs = opts.postReadySettleMs || 4000;
          setLiveStatus(`Scene ready (luma ${visualReady.meanLuma ?? '—'}) — settling ${(settleMs / 1000).toFixed(1)}s for ${group.resolution} · ${renderMode}…`, 'warmup');
          for (let w = 0; w < settleMs; w += 100) {
            if (runner.cancel) break;
            await sleep(100);
          }

          const caseId = `c-${++runner.caseCounter}-${Math.random().toString(36).slice(2, 6)}`;
          const caseKey = `${group.resolution}|${renderMode}|fps${group.gameFps}|br${group.bitrateMbps}|scenario:${scenarioKeyPart(groupScenario)}`;
          const metricKind = renderMode === 'canvas' ? 'xToCanvasDraw' : 'xToVideoCallback';

          setLiveStatus(`Running ${group.resolution} · ${renderMode}: wsPing + stream tail (${runner.doneCases + 1}/${runner.totalCases})`, 'case');
          const s0 = await snapshotStats(runner.pc);
          const iceRtts = [];
          const icePoll = setInterval(async () => {
            const s = await snapshotStats(runner.pc);
            if (s.rttMs !== null) iceRtts.push(s.rttMs);
          }, 1000);
          const healthT0 = performance.now();
          const staleDropStart = runner.renderMode === 'canvas' ? runner.canvasDropped : null;

          let pingSamples = [], xtSamples = [], caseStatus = 'done', caseErr = null;
          try {
            pingSamples = await runWsPing(runRecord.runToken, wsPingCount, 2, wsPingTimeoutMs);
            xtSamples = await runXTail(xTailCount, xTailTimeoutMs, metricKind);
            if (runner.cancel) caseStatus = 'cancelled';
            else if (document.hidden || pingSamples.length < wsPingCount + 2 || xtSamples.length < xTailCount) {
              caseStatus = document.hidden ? 'interrupted' : (runner.cancel ? 'cancelled' : 'done');
            }
          } catch (err) {
            caseStatus = runner.cancel ? 'cancelled' : 'error';
            caseErr = String(err && err.message || err);
          } finally {
            clearInterval(icePoll);
            try { wsSend({ type: 'bench-stop' }); } catch {}
          }
          const s1 = await snapshotStats(runner.pc);
          const healthDt = performance.now() - healthT0;
          const sh = computeStreamHealth(s0, s1, healthDt, iceRtts, staleDropStart);
          pubSess = (await getPublicSession(session.id)) || pubSess;

          const payload = {
            caseKey, orderIndex: runner.orderCounter++, scenarioLabel: groupScenario,
            status: caseStatus,
            error: caseErr,
            skipReason: null,
            config: { resolution: group.resolution, renderMode, gameFps: group.gameFps, bitrateMbps: group.bitrateMbps, skipSplash },
            probeConfig: { wsPingCount, wsPingTimeoutMs, xTailCount, xTailTimeoutMs, warmupSamples: 2, postReadySettleMs: settleMs },
            metricMeta: { xTail: { metricKind }, wsPing: {} },
            rawMetrics: { wsPing: pingSamples, xTail: xtSamples },
            sessionInfo: {
              sessionId: session.id, sessionCreateToRunningMs: createToRunningMs,
              advertiseIp: pubSess ? pubSess.advertiseIp : null,
              hostUdpPort: pubSess ? pubSess.hostUdpPort : null,
              hello: runner.hello,
            },
            network: {
              iceLocalType: s1.locType || s0.locType, iceRemoteType: s1.remType || s0.remType,
              relayed: (s1.locType === 'relay' || s1.remType === 'relay'),
              iceRttMinMs: iceRtts.length ? +Math.min(...iceRtts).toFixed(1) : null,
              iceRttMaxMs: iceRtts.length ? +Math.max(...iceRtts).toFixed(1) : null,
              iceRttMedianMs: iceRtts.length ? +pctOf(iceRtts, 0.5).toFixed(1) : null,
            },
            flags: { tabInterrupted: caseStatus === 'interrupted', visualsReadyTimeout: visualReady.timeout === true },
            streamHealth: { ...sh, visualReady },
            visualReady,
          };
          const savedResp = await saveCaseSafe(runRecord.id, caseId, payload);
          runner.doneCases++;
          updateProgress();
          if (savedResp && savedResp.case && savedResp.case.metrics) {
            const m = savedResp.case.metrics;
            const wsM = m.wsPing || {}, xtM = m.xTail || {};
            document.getElementById('bnLiveDetail').textContent =
              `Saved ${caseId} · wsPing median ${wsM.medianOkMs ?? '—'} ms (${wsM.okCount}/${wsM.totalCount}) · ` +
              `stream tail median ${xtM.medianOkMs ?? '—'} ms (${xtM.okCount}/${xtM.totalCount})`;
          }
          if (caseStatus === 'cancelled' || caseStatus === 'interrupted') {
            if (caseStatus === 'cancelled') { finalStatus = 'cancelled'; break; }
            const okVis = await waitForVisibleTab();
            if (!okVis) { finalStatus = 'cancelled'; break; }
          }
        }

        disconnectBenchStream();
        if (session && session.id) await safeStopSession(session.id);
        runner.sessionId = null;
        if (finalStatus === 'cancelled') break;
      }
    } catch (fatalErr) {
      finalStatus = runner.cancel ? 'cancelled' : 'error';
      document.getElementById('bnLiveDetail').textContent = 'Battery stopped with error: ' + String(fatalErr && fatalErr.message || fatalErr);
    } finally {
      disconnectBenchStream();
      if (runner.sessionId) { await safeStopSession(runner.sessionId); runner.sessionId = null; }
      await flushSyncQueue();
      try {
        await benchApi(`/api/bench/runs/${runRecord.id}`, { method: 'PUT', body: JSON.stringify({ status: finalStatus, finishedAt: new Date().toISOString() }) });
      } catch (e) {
        console.warn('Could not finalize run status', e);
      }
      runner.active = false;
      runner.phase = finalStatus;
      document.getElementById('bnCancelBtn').disabled = true;
      document.getElementById('bnPausePanel').classList.add('hidden');
      setLiveStatus(
        finalStatus === 'done' ? 'Battery complete — results saved to History.' :
        finalStatus === 'cancelled' ? 'Battery cancelled — completed cases saved in History.' :
        'Battery ended with an error — partial results saved in History.', finalStatus
      );
      if (failGroupErrors) document.getElementById('bnLiveDetail').textContent += ` (${failGroupErrors} session group(s) failed to launch — recorded as error cases)`;
      const viewBtn = document.getElementById('bnViewDoneRunBtn');
      viewBtn.style.display = '';
      viewBtn.onclick = () => { showPage('history'); openRunDetail(runRecord.id); };
      runner.lastRunId = runRecord.id;
      return runRecord.id;
    }
  }

  async function safeStopSession(sessionId) {
    try { await benchApi(`/api/sessions/${sessionId}/stop`, { method: 'POST', body: '{}' }); } catch {}
  }

  function promptScenePause(prefill) {
    return new Promise(resolve => {
      const panel = document.getElementById('bnPausePanel');
      const input = document.getElementById('bnPauseScenario');
      input.value = prefill || 'menu';
      panel.classList.remove('hidden');
      setLiveStatus('Scene setup pause — arrange scene in preview below, then click Continue.', 'scene-pause');
      document.getElementById('bnLiveDetail').textContent = 'Manual mouse/keyboard navigation is active inside the preview while paused.';
      runner.onPauseContinue = () => {
        const val = input.value.trim() || prefill || 'scene';
        runner.onPauseContinue = null;
        resolve(val);
      };
    });
  }

  // ── History, Detail, Compare ──

  async function loadHistory() {
    const preset = document.getElementById('bnHistFilterPreset').value;
    const q = document.getElementById('bnHistSearch').value.trim().toLowerCase();
    const data = await benchApi('/api/bench/runs?limit=500');
    ui.runs = data.items || [];
    document.getElementById('bnHistCount').textContent = `(showing up to ${ui.runs.length}, max stored ${data.maxRuns || 300})`;
    const filtered = ui.runs.filter(r => {
      if (preset && r.envPreset !== preset) return false;
      if (q && !(`${r.label || ''} ${r.notes || ''}`.toLowerCase().includes(q))) return false;
      return true;
    });
    const rows = filtered.map(r => {
      const cases = r.caseSummaries || [];
      const findXt = (res) => cases.find(c => c.resolution === res && c.renderMode === 'video') || null;
      const c720 = findXt('1280x720');
      const c1080 = findXt('1920x1080');
      const fmtCell = c => c ? `${c.xTailMedianMs ?? '—'} <span class="bn-muted">(${c.xTailOk}/${c.xTailTotal})</span>` : '<span class="bn-muted">—</span>';
      const clean = cases.length > 0 && cases.every(c => c.status === 'done' && (!c.xTailTotal || c.xTailOk === c.xTailTotal));
      const statusBadge = r.status === 'done' ? (clean ? '<span class="bn-badge ok">clean</span>' : '<span class="bn-badge warn">partial/timeouts</span>')
        : r.status === 'running' ? '<span class="bn-badge warn">running</span>' : `<span class="bn-badge muted">${esc(r.status)}</span>`;
      return `<tr>
        <td><input type="checkbox" class="bnSelChk" data-id="${esc(r.id)}" ${ui.compareIds.has(r.id) ? 'checked' : ''}></td>
        <td><button class="bnPinBtn" data-id="${esc(r.id)}" title="Pin baseline">${r.pinned ? '★' : '☆'}</button></td>
        <td style="white-space:nowrap;">${esc((r.createdAt || '').replace('T', ' ').slice(0, 19))}</td>
        <td><strong>${esc(r.label)}</strong><br><span class="bn-muted">${esc(r.envPreset || '')}${r.gameId ? ' · ' + esc(r.gameId) : ''}</span></td>
        <td>${statusBadge}<br><span class="bn-muted" style="font-size:11px;">${esc(r.uiBuildStamp || '')}</span></td>
        <td>${fmtCell(c720)}</td>
        <td>${fmtCell(c1080)}</td>
        <td>${r.feel ? `<span class="bn-badge muted">${esc(r.feel)}</span>` : ''}</td>
        <td style="white-space:nowrap;">
          <button class="bnViewBtn" data-id="${esc(r.id)}">View</button>
          <button class="bnCsvBtn" data-id="${esc(r.id)}">CSV</button>
          <button class="bnDelBtn" data-id="${esc(r.id)}" class="danger">Del</button>
        </td>
      </tr>`;
    }).join('');
    document.getElementById('bnHistoryTableWrap').innerHTML = `
      <table class="bn-table">
        <thead><tr><th>Sel</th><th>Pin</th><th>Created</th><th>Label</th><th>Status / UI</th><th>720p video tail med</th><th>1080p video tail med</th><th>Feel</th><th>Actions</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="9" class="bn-muted">No saved runs yet.</td></tr>'}</tbody>
      </table>`;

    document.querySelectorAll('.bnSelChk').forEach(el => el.addEventListener('change', () => {
      const id = el.dataset.id;
      if (el.checked) ui.compareIds.add(id); else ui.compareIds.delete(id);
    }));
    document.querySelectorAll('.bnViewBtn').forEach(el => el.addEventListener('click', () => openRunDetail(el.dataset.id)));
    document.querySelectorAll('.bnCsvBtn').forEach(el => el.addEventListener('click', () => downloadFile(`/api/bench/runs/${el.dataset.id}/export.csv`, 'run.csv')));
    document.querySelectorAll('.bnDelBtn').forEach(el => el.addEventListener('click', async () => {
      if (!confirm('Delete this bench run permanently?')) return;
      await benchApi(`/api/bench/runs/${el.dataset.id}`, { method: 'DELETE' });
      ui.compareIds.delete(el.dataset.id);
      loadHistory();
    }));
    document.querySelectorAll('.bnPinBtn').forEach(el => el.addEventListener('click', async () => {
      const stub = ui.runs.find(r => r.id === el.dataset.id);
      await benchApi(`/api/bench/runs/${el.dataset.id}`, { method: 'PUT', body: JSON.stringify({ pinned: !stub.pinned }) });
      loadHistory();
    }));
  }

  function fmtMetricCell(m, baseM, metricKind, isBaseline) {
    if (!m) return '<td class="bn-muted">—</td>';
    if (m.statusSkipped) return '<td class="bn-muted">skipped</td>';
    const main = `<strong>${m.medianOkMs ?? '—'}</strong> ms <span class="bn-muted">(${m.okCount}/${m.totalCount})</span>`;
    let deltaHtml = '';
    if (!isBaseline) {
      const sameKind = (m.metricKind || null) === (baseM && baseM.metricKind || null);
      const cleanBoth = baseM && m.okCount === m.totalCount && m.totalCount > 0 && baseM.okCount === baseM.totalCount;
      if (baseM && sameKind && cleanBoth && m.medianOkMs !== null && baseM.medianOkMs !== null) {
        const diff = +(m.medianOkMs - baseM.medianOkMs).toFixed(1);
        const color = diff <= -5 ? '#4ade80' : (diff >= 5 ? '#f87171' : '#9ca3af');
        deltaHtml = `<br><span style="color:${color}; font-size:11px;">${diff >= 0 ? '+' : ''}${diff} ms</span>`;
      } else if (baseM) {
        deltaHtml = `<br><span class="bn-muted" style="font-size:11px;">${sameKind ? 'delta n/a (timeouts/incomplete)' : 'different metricKind'}</span>`;
      }
    }
    return `<td>${main}${deltaHtml}<br><span class="bn-muted" style="font-size:10px;">p95cap ${m.p95AllCapMs ?? '—'}</span></td>`;
  }

  async function openRunDetail(runId) {
    const run = await benchApi(`/api/bench/runs/${runId}`);
    ui.currentDetailId = runId;
    showPage('detail');
    const env = run.environment || {};
    const subj = run.subjective || {};
    const rows = (run.cases || []).map(c => {
      const m = c.metrics || {};
      const ws = m.wsPing || {}, xt = m.xTail || {};
      const cfg = c.config || {};
      const sh = c.streamHealth || {};
      const flags = [];
      if (c.status === 'skipped') flags.push('<span class="bn-badge muted">skipped</span>');
      if (c.status === 'error') flags.push(`<span class="bn-badge bad">error</span>`);
      if (c.status === 'cancelled' || c.status === 'interrupted') flags.push(`<span class="bn-badge warn">${esc(c.status)}</span>`);
      if ((ws.timeoutCount || 0) > 0 || (xt.timeoutCount || 0) > 0) flags.push(`<span class="bn-badge warn">timeouts</span>`);
      const net = c.network || {};
      if (net.relayed || (c.flags && c.flags.relayed)) flags.push('<span class="bn-badge warn">relay</span>');
      if (c.flags && c.flags.otherSessionsRunning) flags.push(`<span class="bn-badge warn">others:${c.flags.otherSessionsRunning}</span>`);
      if (c.flags && c.flags.visualsReadyTimeout) flags.push('<span class="bn-badge bad">visual-ready timeout</span>');
      return `<tr>
        <td><strong>${esc(cfg.resolution)}</strong> ${esc(cfg.renderMode)}<br><span class="bn-muted">${esc(cfg.gameFps)}fps · ${esc(cfg.bitrateMbps)} Mbps</span></td>
        <td>${esc(c.scenarioLabel)}<br><span class="bn-muted" style="font-size:10px;">${cfg.skipSplash ? 'skipSplash · ' : ''}${sh.visualReady && sh.visualReady.meanLuma !== undefined ? `luma ${sh.visualReady.meanLuma} · ready wait ${(sh.visualReady.waitMs / 1000).toFixed(1)}s` : ''}</span></td>
        <td>${ws.medianOkMs ?? '—'} ms <span class="bn-muted">(${ws.okCount ?? 0}/${ws.totalCount ?? 0})</span></td>
        <td>${xt.medianOkMs ?? '—'} ms <span class="bn-muted">(${xt.okCount ?? 0}/${xt.totalCount ?? 0})</span><br><span class="bn-muted" style="font-size:10px;">${esc(xt.metricKind || '')} · p95cap ${xt.p95AllCapMs ?? '—'}</span></td>
        <td>${sh.avgFps ?? '—'} fps · ${sh.avgMbps ?? '—'} Mbps<br><span class="bn-muted" style="font-size:10px;">jb ${sh.jbDelayMs ?? '—'}ms · dec ${sh.decodeMs ?? '—'}ms · frz ${sh.freezeDelta ?? 0} · drop ${sh.droppedDelta ?? 0}</span></td>
        <td>CPU ${sh.containerCpuPctAvg !== undefined && sh.containerCpuPctAvg !== null ? sh.containerCpuPctAvg + '%' : '—'}<br><span class="bn-muted" style="font-size:10px;">cap+conv ${sh.captureConvertAvgMs ?? '—'}ms</span></td>
        <td>${flags.join('') || '<span class="bn-badge ok">clean</span>'}${c.error ? `<div class="bn-muted" style="font-size:11px;">${esc(c.error)}</div>` : ''}${c.skipReason ? `<div class="bn-muted" style="font-size:11px;">${esc(c.skipReason)}</div>` : ''}</td>
        <td style="white-space:nowrap;"><button class="bnRerunCaseBtn" data-caseid="${esc(c.caseId)}" ${c.status === 'skipped' ? 'disabled' : ''}>Re-run</button></td>
      </tr>` +
        `<tr><td colspan="8" style="padding:0 8px 8px;"><details><summary class="bn-muted" style="cursor:pointer; font-size:11px;">Raw samples & session info (${esc(c.caseId)})</summary><pre class="bn-pre">${esc(JSON.stringify({ sessionInfo: c.sessionInfo, network: c.network, probeConfig: c.probeConfig, samples: c.samples }, null, 2))}</pre></details></td></tr>`;
    }).join('');

    document.getElementById('bnPageDetail').innerHTML = `
      <div class="bn-card">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
          <strong>${esc(run.label)}</strong>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button id="bnDetailBackBtn">← Back to History</button>
            <button id="bnDetailExportJson">Download JSON</button>
            <button id="bnDetailExportCsv">Download CSV</button>
            <button id="bnDetailAddCompare">Add to Compare</button>
          </div>
        </div>
        <div class="bn-kv" style="margin-top:10px;">
          <div class="bn-muted">Created / status</div><div>${esc(run.createdAt)} · ${esc(run.status)}</div>
          <div class="bn-muted">Environment / preset</div><div>${esc(run.envPreset)} · ${esc(env.protocol || '')} · secureContext ${esc(env.secureContext)}</div>
          <div class="bn-muted">Page / commit</div><div>${esc(env.pageUrl || '')}<br>${esc(run.uiBuildStamp || '')}</div>
          <div class="bn-muted">Scenario labels</div><div>${esc([...new Set((run.cases || []).map(c => c.scenarioLabel))].join(', '))}</div>
          <div class="bn-muted">Notes</div><div>${esc(run.notes || '')}</div>
        </div>
        <div style="display:flex; align-items:center; gap:14px; flex-wrap:wrap; margin-top:10px;">
          <label>Subjective feel <select id="bnDetailFeel">
            <option value="" ${!subj.feel ? 'selected' : ''}>unrated</option>
            <option value="great" ${subj.feel === 'great' ? 'selected' : ''}>great</option>
            <option value="ok" ${subj.feel === 'ok' ? 'selected' : ''}>ok</option>
            <option value="laggy" ${subj.feel === 'laggy' ? 'selected' : ''}>laggy</option>
          </select></label>
          <input id="bnDetailFeelNote" type="text" placeholder="feel note" value="${esc(subj.note || '')}" style="min-width:240px;">
          <button id="bnDetailSaveMeta">Save annotations</button>
          <span id="bnDetailSaveMsg" class="bn-muted"></span>
        </div>
      </div>
      <div class="bn-card" style="overflow-x:auto;">
        <table class="bn-table">
          <thead><tr><th>Case config</th><th>Scenario</th><th>wsPing med</th><th>Stream tail med</th><th>Stream health</th><th>Container</th><th>Flags</th><th></th></tr></thead>
          <tbody>${rows || '<tr><td colspan="8" class="bn-muted">No cases recorded.</td></tr>'}</tbody>
        </table>
      </div>`;

    document.getElementById('bnDetailBackBtn').onclick = () => showPage('history');
    document.getElementById('bnDetailExportJson').onclick = () => downloadFile(`/api/bench/runs/${runId}/export`, 'run.json');
    document.getElementById('bnDetailExportCsv').onclick = () => downloadFile(`/api/bench/runs/${runId}/export.csv`, 'run.csv');
    document.getElementById('bnDetailAddCompare').onclick = () => {
      ui.compareIds.add(runId);
      showPage('compare');
    };
    document.getElementById('bnDetailSaveMeta').onclick = async () => {
      await benchApi(`/api/bench/runs/${runId}`, {
        method: 'PUT',
        body: JSON.stringify({ subjective: { feel: document.getElementById('bnDetailFeel').value || null, note: document.getElementById('bnDetailFeelNote').value || null } }),
      });
      document.getElementById('bnDetailSaveMsg').textContent = 'Saved.';
    };
    document.querySelectorAll('.bnRerunCaseBtn').forEach(el => el.addEventListener('click', async () => {
      const c = (run.cases || []).find(x => x.caseId === el.dataset.caseid);
      if (!c) return;
      document.getElementById('vnmBenchOverlay').classList.remove('hidden');
      showPage('new');
      document.getElementById('bnLabel').value = (run.label || 'run') + '-rerun';
      await startBattery({
        groups: [{ resolution: c.config.resolution, gameFps: c.config.gameFps, bitrateMbps: c.config.bitrateMbps, modes: [c.config.renderMode] }],
        label: (run.label || 'run') + '-rerun',
        envPreset: run.envPreset,
        gameId: run.gameId,
        scenarioLabel: c.scenarioLabel,
        parentRunId: runId,
      });
    }));
  }

  function renderComparePicker() {
    benchApi('/api/bench/runs?limit=500').then(data => {
      ui.runs = data.items || [];
      const wrap = document.getElementById('bnComparePickerWrap');
      wrap.innerHTML = ui.runs.map(r =>
        `<label style="display:flex; width:100%; margin:2px 0;"><input type="checkbox" class="bnCmpPickChk" data-id="${esc(r.id)}" ${ui.compareIds.has(r.id) ? 'checked' : ''}> ` +
        `<span>${r.pinned ? '★ ' : ''}${esc((r.createdAt || '').slice(0, 16).replace('T', ' '))} · <strong>${esc(r.label)}</strong> <span class="bn-muted">(${esc(r.envPreset)} · ${esc(r.status)})</span></span></label>`
      ).join('') || '<div class="bn-muted">No saved runs to compare yet.</div>';
      document.querySelectorAll('.bnCmpPickChk').forEach(el => el.addEventListener('change', () => {
        if (el.checked) ui.compareIds.add(el.dataset.id); else ui.compareIds.delete(el.dataset.id);
      }));
    });
  }

  async function runCompare() {
    const ids = [...ui.compareIds].slice(0, 4);
    const out = document.getElementById('bnCompareResult');
    if (ids.length < 2) { out.innerHTML = '<div class="bn-muted">Select at least 2 runs to compare.</div>'; return; }
    const runs = await Promise.all(ids.map(id => benchApi(`/api/bench/runs/${id}`)));
    const rowMap = new Map();
    runs.forEach((run, ri) => {
      (run.cases || []).forEach(c => {
        if (c.status === 'skipped') return;
        const m = c.metrics || {};
        for (const metricId of ['wsPing', 'xTail']) {
          if (!m[metricId]) continue;
          const key = `${c.caseKey}::${metricId}`;
          if (!rowMap.has(key)) rowMap.set(key, { label: `${c.caseKey} · ${metricId}`, metricId, cells: new Array(runs.length).fill(null), metricKind: m[metricId].metricKind || null });
          rowMap.get(key).cells[ri] = { ...m[metricId] };
        }
      });
      // Also add skipped marker rows so skip intent visible when comparing mixed runs.
      (run.cases || []).forEach(c => {
        if (c.status !== 'skipped') return;
        const key = `${c.caseKey}::skipped`;
        if (!rowMap.has(key)) rowMap.set(key, { label: `${c.caseKey} · (skipped)`, metricId: null, cells: new Array(runs.length).fill(null) });
        rowMap.get(key).cells[ri] = { skipped: true };
      });
    });

    const bodyRows = [];
    for (const [, row] of [...rowMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const base = row.cells[0];
      const cellsHtml = row.cells.map((cell, idx) => {
        if (!cell) return '<td class="bn-muted">—</td>';
        if (cell.skipped) return '<td class="bn-muted">skipped</td>';
        return fmtMetricCell(cell, base, row.metricKind, idx === 0);
      }).join('');
      bodyRows.push(`<tr><td>${esc(row.label)}</td>${cellsHtml}</tr>`);
    }
    const headerCells = runs.map((r, i) =>
      `<th>${i === 0 ? 'Baseline: ' : ''}${esc(r.label)}<br><span class="bn-muted" style="font-weight:normal;">${esc(r.envPreset)} · ${esc(r.environment && r.environment.protocol)} · ${esc((r.createdAt || '').slice(0, 16).replace('T', ' '))}<br>${esc(r.uiBuildStamp || '')}</span></th>`
    ).join('');
    out.innerHTML = `
      <div style="overflow-x:auto;"><table class="bn-table">
        <thead><tr><th>Case · metric</th>${headerCells}</tr></thead>
        <tbody>${bodyRows.join('') || '<tr><td class="bn-muted">No comparable case rows in selected runs.</td></tr>'}</tbody>
      </table></div>`;
  }

  // ── Init / wiring ──
  function init() {
    const styleEl = document.createElement('style');
    styleEl.textContent = css;
    document.head.appendChild(styleEl);

    const ov = document.createElement('div');
    ov.id = 'vnmBenchOverlay';
    ov.className = 'hidden';
    ov.innerHTML = overlayHtml;
    document.body.appendChild(ov);

    // Assign explicit classes for FPS/BR checkboxes (kept out of inline markup to reduce typo risk).
    document.getElementById('bnFps30').classList.add('bnFpsSel');
    document.getElementById('bnFps60').classList.add('bnFpsSel');
    document.getElementById('bnBr4').classList.add('bnBrSel');
    document.getElementById('bnBr12').classList.add('bnBrSel');
    document.getElementById('bnBr20').classList.add('bnBrSel');

    const btn = document.getElementById('benchSuiteBtn');
    if (btn) btn.addEventListener('click', openBench);

    document.getElementById('bnNavNew').onclick = () => showPage('new');
    document.getElementById('bnNavHistory').onclick = () => showPage('history');
    document.getElementById('bnNavCompare').onclick = () => showPage('compare');
    document.getElementById('bnMinBtn').onclick = () => document.getElementById('vnmBenchOverlay').classList.add('hidden');
    document.getElementById('bnCloseBtn').onclick = closeBench;

    document.getElementById('bnRefreshPreBtn').onclick = refreshPreflight;
    document.getElementById('bnStopOthersBtn').onclick = async () => {
      const data = await benchApi('/api/sessions');
      for (const s of data.items || []) { if (s.status !== 'stopped') await safeStopSession(s.id); }
      await sleep(1000);
      refreshPreflight();
    };
    document.getElementById('bnPreset').onchange = applyPresetUI;
    for (const id of ['bnRes720', 'bnRes1080', 'bnModeVideo', 'bnModeCanvas', 'bnFps30', 'bnFps60', 'bnBr4', 'bnBr12', 'bnBr20']) {
      document.getElementById(id).addEventListener('change', renderPlanPreview);
    }
    applyPresetUI();

    document.getElementById('bnStartBtn').onclick = () => startBattery().catch(e => alert('Battery failed to start: ' + e.message));
    document.getElementById('bnCancelBtn').onclick = () => {
      runner.cancel = true;
      if (runner.onPauseContinue) { const fn = runner.onPauseContinue; runner.onPauseContinue = null; fn(); }
      document.getElementById('bnLiveStatus').textContent = 'Cancelling… finishing current sample and saving partial results.';
    };
    document.getElementById('bnContinueBtn').onclick = () => {
      if (runner.onPauseContinue) { const fn = runner.onPauseContinue; runner.onPauseContinue = null; fn(); }
      document.getElementById('bnPausePanel').classList.add('hidden');
    };
    document.getElementById('bnEnlargeBtn').onclick = () => document.getElementById('bnStage').classList.toggle('large');
    document.getElementById('bnSyncRetryBtn').onclick = () => flushSyncQueue().then(loadHistory).catch(() => {});

    document.getElementById('bnHistRefreshBtn').onclick = loadHistory;
    document.getElementById('bnHistFilterPreset').onchange = loadHistory;
    document.getElementById('bnHistSearch').oninput = () => loadHistory();
    document.getElementById('bnExportAllBtn').onclick = () => downloadFile('/api/bench/export/all', 'vnm-bench-export.json');
    document.getElementById('bnExportCsvSelBtn').onclick = () => {
      const ids = [...ui.compareIds].join(',');
      downloadFile(ids ? `/api/bench/export.csv?ids=${encodeURIComponent(ids)}` : '/api/bench/export.csv', 'vnm-bench-samples.csv');
    };
    document.getElementById('bnCompareSelBtn').onclick = () => { if (ui.compareIds.size < 2) { alert('Select at least 2 runs via the left checkboxes.'); return; } showPage('compare'); runCompare(); };
    document.getElementById('bnRunCompareBtn').onclick = runCompare;
    document.getElementById('bnCompareClearBtn').onclick = () => { ui.compareIds.clear(); renderComparePicker(); document.getElementById('bnCompareResult').innerHTML = ''; };
    document.getElementById('bnImportInput').addEventListener('change', async e => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const json = JSON.parse(await file.text());
        const res = await benchApi('/api/bench/runs/import', { method: 'POST', body: JSON.stringify(json) });
        alert(`Import complete: ${res.imported} imported, ${res.skippedDuplicates} duplicate(s) skipped.`);
        loadHistory();
      } catch (err) { alert('Import failed: ' + err.message); }
      e.target.value = '';
    });

    bindPreviewNavigation();
    updateSyncBar();
    window.vnmBench = {
      open: openBench,
      close: () => document.getElementById('vnmBenchOverlay').classList.add('hidden'),
      startBattery,
      runCompare,
      getState: () => ({ active: runner.active, phase: runner.phase, runId: runner.runId, lastRunId: runner.lastRunId, doneCases: runner.doneCases, totalCases: runner.totalCases, pendingSync: runner.pendingSync.length, cancel: runner.cancel }),
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
