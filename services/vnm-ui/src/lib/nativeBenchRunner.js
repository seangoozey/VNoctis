import api from '../hooks/useApi';

const SYNC_STORAGE_KEY = 'vnmBenchPendingSyncM2.v1';

export function readPendingBenchSync() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SYNC_STORAGE_KEY) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writePendingBenchSync(items) {
  try { localStorage.setItem(SYNC_STORAGE_KEY, JSON.stringify(items)); } catch { /* ignore */ }
}

export async function flushPendingBenchSync() {
  const pending = readPendingBenchSync();
  if (!pending.length) return { flushed: 0, remaining: 0 };
  const remaining = [];
  let flushed = 0;
  for (const item of pending) {
    try {
      await api.put(`/native/admin/bench/runs/${item.runId}/cases/${item.caseId}`, item.payload);
      flushed++;
    } catch {
      remaining.push(item);
    }
  }
  writePendingBenchSync(remaining);
  return { flushed, remaining: remaining.length };
}

function persistCaseFailure(runId, caseId, payload) {
  const items = readPendingBenchSync().filter(x => !(x.runId === runId && x.caseId === caseId));
  items.push({ runId, caseId, payload });
  writePendingBenchSync(items);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pctOf(arr, q) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return lo === hi ? s[lo] : s[lo] * (1 - (pos - lo)) + s[hi] * (pos - lo);
}

function scenarioKeyPart(label) {
  return String(label || 'scene').trim().replace(/\s+/g, '_') || 'scene';
}

function readIceAndStats(stats) {
  let v = null, pair = null;
  const byId = {};
  stats.forEach((s) => { byId[s.id] = s; });
  stats.forEach((s) => {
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
    stats.forEach((s) => { byId[s.id] = s; });
    const candidates = [];
    const pairs = [];
    stats.forEach((s) => {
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

/**
 * Runs an objective WebRTC bench battery through vnm-api (owner-authenticated session
 * + admin bench store routes). Timing uses browser performance.now() matched by
 * runToken + seq; timed-out probes are kept in samples (never dropped silently).
 */
export async function runNativeBench(opts) {
  const {
    gameId,
    groups, // [{ resolution: '1280x720', modes: ['canvas', ...] }, ...]
    gameFps = 30,
    bitrateMbps = 12,
    skipSplash = true,
    scenarioLabel = 'scene',
    envPreset = 'custom',
    label = '',
    settleMs = 3000,
    wsPingCount = 20,
    xTailCount = 24,
    wsPingTimeoutMs = 1000,
    xTailTimeoutMs = 2500,
    visualReadyTimeoutMs = 120000,
    stopExisting = true,
    keepSessions = false,
    cancelRef = { current: false },
    getSurfaces,
    onStatus = () => {},
    onDetail = () => {},
    onProgress = () => {},
    onCase = () => {},
    onRunCreated = () => {},
  } = opts;

  const st = {
    ws: null,
    pc: null,
    mediaStream: null,
    renderMode: 'canvas',
    hello: null,
    canvasReader: null,
    canvasPumpActive: false,
    canvasPending: null,
    canvasDrawScheduled: false,
    canvasDropped: 0,
    drawChannel: null,
    pendingPongs: new Map(),
    benchAcks: {},
    benchAckWaiters: {},
    benchStageWaiters: {},
    pendingXTail: null,
    pingSeq: 1,
    caseCounter: 0,
    orderCounter: 0,
  };

  const isCancelled = () => cancelRef.current;

  function localCanvasStop() {
    st.canvasPumpActive = false;
    if (st.drawChannel) {
      try { st.drawChannel.port1.onmessage = null; st.drawChannel.port1.close(); st.drawChannel.port2.close(); } catch { /* ignore */ }
      st.drawChannel = null;
    }
    if (st.canvasReader) { try { st.canvasReader.cancel().catch(() => {}); } catch { /* ignore */ } st.canvasReader = null; }
    if (st.canvasPending) { try { st.canvasPending.close(); } catch { /* ignore */ } st.canvasPending = null; }
  }

  function startLocalCanvas(track, canvasEl) {
    localCanvasStop();
    if (typeof MediaStreamTrackProcessor === 'undefined' || !track || !canvasEl) return false;
    try {
      const processor = new MediaStreamTrackProcessor({ track });
      const reader = processor.readable.getReader();
      st.canvasReader = reader;
      st.canvasPumpActive = true;
      const mc = new MessageChannel();
      st.drawChannel = mc;
      mc.port1.onmessage = () => {
        st.canvasDrawScheduled = false;
        const f = st.canvasPending;
        st.canvasPending = null;
        if (!f) return;
        try {
          const fw = f.displayWidth || f.codedWidth, fh = f.displayHeight || f.codedHeight;
          if (canvasEl.width !== fw || canvasEl.height !== fh) { canvasEl.width = fw; canvasEl.height = fh; }
          canvasEl.getContext('2d').drawImage(f, 0, 0);
        } catch { /* ignore */ } finally {
          try { f.close(); } catch { /* ignore */ }
        }
      };
      mc.port1.start();
      (async () => {
        try {
          while (st.canvasPumpActive) {
            const { value: frame, done } = await reader.read();
            if (done || !frame) break;
            if (!st.canvasPumpActive) { try { frame.close(); } catch { /* ignore */ } break; }
            if (st.canvasPending) { st.canvasDropped++; try { st.canvasPending.close(); } catch { /* ignore */ } }
            st.canvasPending = frame;
            if (!st.canvasDrawScheduled) { st.canvasDrawScheduled = true; mc.port2.postMessage(0); }
          }
        } catch { /* reader cancelled */ }
      })();
      return true;
    } catch { return false; }
  }

  function disconnectBenchStream() {
    localCanvasStop();
    if (st.ws) { try { st.ws.onmessage = null; st.ws.close(); } catch { /* ignore */ } st.ws = null; }
    if (st.pc) { try { st.pc.close(); } catch { /* ignore */ } st.pc = null; }
    const { canvasEl, videoEl } = getSurfaces();
    if (videoEl) { videoEl.srcObject = null; videoEl.style.display = 'none'; }
    if (canvasEl) { canvasEl.style.display = 'none'; canvasEl.getContext('2d').clearRect(0, 0, canvasEl.width, canvasEl.height); }
    st.mediaStream = null;
    st.hello = null;
    for (const [, p] of st.pendingPongs) { clearTimeout(p.timer); p.resolve(null); }
    st.pendingPongs.clear();
    st.pendingXTail = null;
    st.benchAckWaiters = {};
    st.benchStageWaiters = {};
  }

  function wsSend(obj) {
    if (st.ws && st.ws.readyState === WebSocket.OPEN) st.ws.send(JSON.stringify(obj));
  }

  async function connectBenchStream(sessionId, renderMode) {
    disconnectBenchStream();
    st.renderMode = renderMode;
    const { canvasEl, videoEl } = getSurfaces();
    if (videoEl) {
      videoEl.style.display = renderMode === 'video' ? 'block' : 'none';
      videoEl.muted = true;
    }
    if (canvasEl) canvasEl.style.display = renderMode === 'canvas' ? 'block' : 'none';

    const pc = new RTCPeerConnection({ iceServers: [] });
    st.pc = pc;
    const mediaStream = new MediaStream();
    st.mediaStream = mediaStream;
    if (renderMode === 'video' && videoEl) videoEl.srcObject = mediaStream;

    pc.ontrack = (e) => {
      if (!mediaStream.getTracks().includes(e.track)) mediaStream.addTrack(e.track);
      if (e.track.kind === 'video' && renderMode === 'canvas') startLocalCanvas(e.track, canvasEl);
    };
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });

    const { ticket, path } = await api.post(`/native/sessions/${sessionId}/signal-ticket`, {});
    if (isCancelled()) throw new Error('cancelled');
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${wsProto}//${window.location.host}${path}`, ['vnm-native', `ticket.${ticket}`]);
    st.ws = ws;

    ws.onmessage = async (ev) => {
      if (st.pc !== pc) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'answer' && msg.sdp) {
        try { await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp }); } catch (err) { console.error('bench setRemoteDescription failed', err); }
        return;
      }
      if (msg.type === 'ice' && msg.candidate) {
        try { await pc.addIceCandidate(msg.candidate); } catch { /* ignore */ }
        return;
      }
      if (msg.type === 'hello') { st.hello = msg; return; }
      if (msg.type === 'pong') {
        const key = `${msg.runToken}:${msg.seq}`;
        const p = st.pendingPongs.get(key);
        if (!p) return;
        st.pendingPongs.delete(key);
        clearTimeout(p.timer);
        p.resolve({ ok: true, ms: performance.now() - p.tSend });
        return;
      }
      if (msg.type === 'bench-ack') {
        if (msg.stage === 'start' || msg.stage === 'stop') {
          const w = st.benchStageWaiters[msg.stage];
          if (w) { clearTimeout(w.timer); st.benchStageWaiters[msg.stage] = null; w.resolve(msg); }
          return;
        }
        if (msg.stage === 'ping') {
          st.benchAcks[msg.seq] = { t: performance.now(), drawMs: msg.drawMs };
          const w = st.benchAckWaiters[msg.seq];
          if (w) { delete st.benchAckWaiters[msg.seq]; w(msg); }
        }
      }
    };

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WebSocket signaling open timed out (15s).')), 15000);
      ws.onopen = () => { clearTimeout(t); resolve(); };
      ws.onerror = () => { clearTimeout(t); reject(new Error('WebSocket signaling error.')); };
      ws.onclose = (ev) => { clearTimeout(t); reject(new Error('WebSocket closed early (code ' + ev.code + ').')); };
    });
    if (st.ws !== ws || isCancelled()) throw new Error('Stream superseded or cancelled.');

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (pc.iceGatheringState !== 'complete') {
      await new Promise((resolve) => {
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
        const ready = renderMode === 'video' ? (videoEl?.videoWidth || 0) > 0 : (canvasEl?.width || 0) > 0;
        if (isCancelled()) { clearInterval(timer); reject(new Error('cancelled')); }
        else if (connected && ready && st.hello) { clearInterval(timer); resolve(); }
        else if (pc.connectionState === 'failed' || performance.now() - t0 > 90000) {
          clearInterval(timer);
          reject(new Error('WebRTC stream failed to reach connected+playing state within 90s (state=' + pc.connectionState + ').'));
        }
      }, 200);
    });
    // Give the stream a short moment to switch cleanly away from the previous peer.
    await sleep(400);
  }

  async function runWsPing(runToken, count, warmupCount, timeoutMs) {
    const out = [];
    for (let i = 1; i <= warmupCount + count; i++) {
      if (isCancelled() || document.hidden) break;
      const warmup = i <= warmupCount;
      const seq = st.pingSeq++;
      const key = `${runToken}:${seq}`;
      const t0 = performance.now();
      const p = new Promise((resolve) => {
        const timer = setTimeout(() => { st.pendingPongs.delete(key); resolve({ ok: false, timedOut: true, ms: null }); }, timeoutMs);
        st.pendingPongs.set(key, { tSend: t0, timer, resolve });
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
    return new Promise((resolve) => {
      const timer = setTimeout(() => { st.benchStageWaiters[stage] = null; resolve(null); }, timeoutMs);
      st.benchStageWaiters[stage] = { resolve, timer };
      wsSend({ type: typeMap[stage] });
    });
  }

  async function waitForGameVisualsReady(timeoutMs = 120000) {
    const t0 = performance.now();
    const probeCanvas = document.createElement('canvas');
    probeCanvas.width = 32; probeCanvas.height = 18;
    const ctx = probeCanvas.getContext('2d', { willReadFrequently: true });
    let brightStreak = 0, lastLuma = 0, checks = 0;
    while (performance.now() - t0 < timeoutMs) {
      if (isCancelled()) return { ready: false, cancelled: true, waitMs: Math.round(performance.now() - t0) };
      await sleep(400);
      checks++;
      const { canvasEl, videoEl } = getSurfaces();
      const isCanvas = st.renderMode === 'canvas';
      const src = isCanvas ? canvasEl : videoEl;
      const w = isCanvas ? src?.width : src?.videoWidth;
      const h = isCanvas ? src?.height : src?.videoHeight;
      if (src && w > 0 && h > 0) {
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
        onStatus(`Waiting for game graphics on screen (mean luma ${lastLuma.toFixed(1)}, waited ${Math.round((performance.now() - t0) / 1000)}s)…`, 'booting-visuals');
      }
    }
    return { ready: false, timeout: true, waitMs: Math.round(performance.now() - t0), meanLuma: +lastLuma.toFixed(1), checks };
  }

  async function runXTail(count, timeoutMs, metricKind) {
    const out = [];
    const { canvasEl, videoEl } = getSurfaces();
    const isCanvas = metricKind === 'xToCanvasDraw';
    const srcEl = isCanvas ? canvasEl : videoEl;
    const srcWidth = () => (isCanvas ? canvasEl?.width : videoEl?.videoWidth) || 0;

    const cv = document.createElement('canvas');
    cv.width = 16; cv.height = 16;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    let lastLum = null;
    let loopActive = true;

    function tick() {
      if (!loopActive) return;
      try {
        const s = Math.min(48, srcWidth() || 1280);
        if (srcEl) {
          ctx.drawImage(srcEl, 0, 0, s, s, 0, 0, 16, 16);
          const d = ctx.getImageData(0, 0, 16, 16).data;
          let sum = 0;
          for (let i = 0; i < d.length; i += 16) sum += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
          lastLum = sum / (d.length / 16);
          const p = st.pendingXTail;
          if (p) {
            const ok = p.want === 1 ? lastLum > 150 : lastLum < 105;
            if (ok && performance.now() >= p.tSend) { st.pendingXTail = null; p.resolve(performance.now() - p.tSend); }
          }
        }
      } catch { /* ignore */ }
      if (loopActive) {
        if (isCanvas) setTimeout(tick, 4);
        else if (videoEl?.requestVideoFrameCallback) videoEl.requestVideoFrameCallback(tick);
        else setTimeout(tick, 16);
      }
    }
    if (!isCanvas && videoEl?.requestVideoFrameCallback) videoEl.requestVideoFrameCallback(tick);
    else setTimeout(tick, isCanvas ? 4 : 16);

    try {
      const started = await sendBenchStage('start', 4000);
      if (!started) throw new Error('Server did not acknowledge bench-start.');
      const warmT = performance.now();
      while ((lastLum === null || lastLum <= 150) && performance.now() - warmT < 4000 && !isCancelled()) await sleep(25);
      if (lastLum === null || lastLum <= 150) throw new Error('Probe window never became visible on stream (lastLum=' + lastLum + ').');
      await sleep(300);

      for (let i = 1; i <= count; i++) {
        if (isCancelled() || document.hidden) break;
        const want = i % 2 === 1 ? 0 : 1;
        await sleep(80);
        const seq = i;
        delete st.benchAcks[seq];
        const tSend = performance.now();
        const g2gP = new Promise((res) => { st.pendingXTail = { want, tSend, resolve: res }; });
        const ackP = new Promise((res) => { st.benchAckWaiters[seq] = res; });
        wsSend({ type: 'bench-ping', want, seq });
        const g2g = await Promise.race([g2gP, sleep(timeoutMs).then(() => null)]);
        if (st.pendingXTail) st.pendingXTail = null;
        await Promise.race([ackP, sleep(50)]);
        const ack = st.benchAcks[seq];
        out.push({
          seq, want, metricKind,
          ok: g2g !== null,
          timedOut: g2g === null,
          ms: g2g !== null ? +g2g.toFixed(2) : null,
          wsAckMs: ack ? +(ack.t - tSend).toFixed(2) : null,
          serverDrawMs: ack && ack.drawMs !== undefined ? +Number(ack.drawMs).toFixed(2) : null,
        });
        onDetail(`Stream-latency probe: sample ${out.length}/${count} (last ${g2g !== null ? g2g.toFixed(1) + ' ms' : 'timeout'})`);
      }
      await sendBenchStage('stop', 1500);
    } finally {
      loopActive = false;
      st.pendingXTail = null;
      try { wsSend({ type: 'bench-stop' }); } catch { /* ignore */ }
    }
    return out;
  }

  async function waitForVisibleTab() {
    if (!document.hidden) return true;
    onStatus('Paused — browser tab is hidden (Chrome throttles timers). Return to this tab to continue.', 'Tab hidden');
    while (document.hidden) {
      if (isCancelled()) return false;
      await sleep(500);
    }
    await sleep(1500);
    return !isCancelled();
  }

  async function getPublicSession(sessionId) {
    try { return await api.get(`/native/sessions/${sessionId}`); } catch { return null; }
  }

  async function waitForSessionRunning(sessionId, timeoutMs = 180000) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeoutMs) {
      if (isCancelled()) throw new Error('cancelled');
      const s = await api.get(`/native/sessions/${sessionId}`);
      if (s.status === 'running') return s;
      if (s.status === 'error' || s.status === 'exited' || s.status === 'stopped') {
        throw new Error('Game session exited before running (status=' + s.status + '): ' + (s.error || ''));
      }
      await sleep(1000);
    }
    throw new Error('Session did not reach running status within timeout.');
  }

  async function safeStopSession(sessionId) {
    if (!sessionId) return false;
    try { await api.post(`/native/sessions/${sessionId}/stop`); return true; } catch { return false; }
  }

  async function saveCaseSafe(runId, caseId, payload) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await api.put(`/native/admin/bench/runs/${runId}/cases/${caseId}`, payload);
      } catch {
        if (attempt === 0) await sleep(1000);
        else {
          persistCaseFailure(runId, caseId, payload);
          onDetail('Warning: case save failed twice; result queued in localStorage for Retry sync.');
          return null;
        }
      }
    }
    return null;
  }

  async function createSessionGroup(group, scenario) {
    const body = { gameId, resolution: group.resolution, gameFps, bitrateMbps, skipSplash };
    try {
      return await api.post('/native/sessions', body);
    } catch (err) {
      if (err.status === 409 && err.code === 'SESSION_ALREADY_RUNNING' && err.existingSessionId && stopExisting) {
        onStatus(`Stopping existing session for ${group.resolution} to free it for bench…`, 'stopping-existing');
        await safeStopSession(err.existingSessionId);
        for (let i = 0; i < 20; i++) {
          await sleep(1000);
          if (isCancelled()) throw new Error('cancelled');
          try {
            return await api.post('/native/sessions', body);
          } catch (retryErr) {
            if (retryErr.status !== 409) throw retryErr;
          }
        }
        throw new Error('Existing session was still active after stop retry window.');
      }
      throw err;
    }
  }

  await flushPendingBenchSync().catch(() => {});

  const totalCaseSlots = groups.reduce((n, g) => n + g.modes.length, 0);
  const runRecord = await api.post('/native/admin/bench/runs', {
    label: label || `${envPreset}-bench-${new Date().toISOString().slice(0, 16)}`,
    envPreset,
    gameId,
    status: 'running',
    notes: null,
    uiBuildStamp: 'integrated-m2',
    environment: {
      protocol: window.location.protocol,
      pageUrl: window.location.origin + window.location.pathname,
      host: window.location.host,
      userAgent: navigator.userAgent,
      secureContext: !!window.isSecureContext,
      mode: 'integrated-m2',
    },
  });
  onRunCreated(runRecord);

  const runId = runRecord.id;
  const createdSessionIds = new Set();
  let doneCases = 0;
  let finalStatus = 'done';
  onProgress(0, totalCaseSlots);

  const stopCreatedSessions = async () => {
    if (keepSessions) return;
    const ids = [...createdSessionIds];
    await Promise.all(ids.map((sid) => safeStopSession(sid)));
  };

  try {
    for (let gi = 0; gi < groups.length; gi++) {
      if (isCancelled()) { finalStatus = 'cancelled'; break; }
      if (!(await waitForVisibleTab())) { finalStatus = 'cancelled'; break; }
      const group = groups[gi];
      const groupScenario = scenarioLabel || 'scene';
      onStatus(`Launching session group ${gi + 1}/${groups.length}: ${group.resolution} · ${gameFps} fps · ${bitrateMbps} Mbps`, `launching-${gi}`);
      onDetail(`Creating native game container for ${group.resolution}…`);

      let session = null;
      let createToRunningMs = null;
      try {
        const tCreate = performance.now();
        session = await createSessionGroup(group, groupScenario);
        createdSessionIds.add(session.id);
        onStatus(`Waiting for game boot (${group.resolution}, session ${session.id})…`, 'booting');
        await waitForSessionRunning(session.id, 180000);
        createToRunningMs = Math.round(performance.now() - tCreate);
      } catch (err) {
        if (isCancelled() || String(err.message) === 'cancelled') {
          finalStatus = 'cancelled';
          if (session?.id) createdSessionIds.delete(session.id);
          if (session?.id && !keepSessions) await safeStopSession(session.id);
          break;
        }
        for (const rm of group.modes) {
          const caseId = `c-${++st.caseCounter}-${Math.random().toString(36).slice(2, 6)}`;
          const payload = {
            caseKey: `${group.resolution}|${rm}|fps${gameFps}|br${bitrateMbps}|scenario:${scenarioKeyPart(groupScenario)}`,
            orderIndex: st.orderCounter++, scenarioLabel: groupScenario, status: 'error',
            error: 'Session launch failed: ' + String(err.message || err),
            config: { resolution: group.resolution, renderMode: rm, gameFps, bitrateMbps, skipSplash },
            rawMetrics: {},
          };
          await saveCaseSafe(runId, caseId, payload);
          doneCases++;
          onCase({ ...payload, caseId });
          onProgress(doneCases, totalCaseSlots);
        }
        if (session?.id) { createdSessionIds.delete(session.id); if (!keepSessions) await safeStopSession(session.id); }
        continue;
      }

      for (const renderMode of group.modes) {
        if (isCancelled()) { finalStatus = 'cancelled'; break; }

        const nextCaseId = () => `c-${++st.caseCounter}-${Math.random().toString(36).slice(2, 6)}`;
        const caseKey = `${group.resolution}|${renderMode}|fps${gameFps}|br${bitrateMbps}|scenario:${scenarioKeyPart(groupScenario)}`;
        const config = { resolution: group.resolution, renderMode, gameFps, bitrateMbps, skipSplash };

        if (renderMode === 'canvas' && typeof MediaStreamTrackProcessor === 'undefined') {
          const caseId = nextCaseId();
          const payload = {
            caseKey, orderIndex: st.orderCounter++, scenarioLabel: groupScenario, status: 'skipped',
            skipReason: 'canvas mode requires secure context with MediaStreamTrackProcessor (use HTTPS or localhost)',
            config, rawMetrics: {},
          };
          await saveCaseSafe(runId, caseId, payload);
          doneCases++;
          onCase({ ...payload, caseId });
          onProgress(doneCases, totalCaseSlots);
          continue;
        }

        onStatus(`Connecting bench stream (${group.resolution} · ${renderMode})…`, 'connecting');
        onDetail('');
        try {
          await connectBenchStream(session.id, renderMode);
        } catch (err) {
          if (isCancelled() || String(err.message) === 'cancelled') { finalStatus = 'cancelled'; break; }
          const caseId = nextCaseId();
          const diag = await collectIceDiagnostics(st.pc);
          const errPub = await getPublicSession(session.id);
          onDetail(`Connect failed (${session.id}, hostUdpPort ${errPub?.hostUdpPort ?? '?'}): ${err.message || err}`);
          const payload = {
            caseKey, orderIndex: st.orderCounter++, scenarioLabel: groupScenario, status: 'error',
            error: 'Stream connection failed: ' + String(err.message || err),
            config,
            sessionInfo: { sessionId: session.id, hostUdpPort: errPub?.hostUdpPort ?? null, advertiseIp: errPub?.advertiseIp ?? null },
            network: { iceDiagnostics: diag },
            rawMetrics: {},
          };
          await saveCaseSafe(runId, caseId, payload);
          doneCases++;
          onCase({ ...payload, caseId });
          onProgress(doneCases, totalCaseSlots);
          disconnectBenchStream();
          continue;
        }

        let pubSess = await getPublicSession(session.id);
        onStatus(`Waiting for game graphics on screen (${group.resolution} · ${renderMode})…`, 'booting-visuals');
        const visualReady = await waitForGameVisualsReady(visualReadyTimeoutMs);
        if (visualReady.cancelled || isCancelled()) { finalStatus = 'cancelled'; disconnectBenchStream(); break; }

        // Park cursor bottom-right (outside top-left 48x48 probe window).
        wsSend({ type: 'input', event: { kind: 'mousemove', nx: 0.98, ny: 0.98 } });
        onStatus(`Scene ready (luma ${visualReady.meanLuma ?? '—'}) — settling ${(settleMs / 1000).toFixed(1)}s for ${group.resolution} · ${renderMode}…`, 'warmup');
        for (let w = 0; w < settleMs; w += 100) {
          if (isCancelled()) break;
          await sleep(100);
        }

        const caseId = nextCaseId();
        const metricKind = renderMode === 'canvas' ? 'xToCanvasDraw' : 'xToVideoCallback';

        onStatus(`Running ${group.resolution} · ${renderMode}: wsPing + stream tail (${doneCases + 1}/${totalCaseSlots})`, 'case');
        const s0 = await snapshotStats(st.pc);
        const iceRtts = [];
        const icePoll = setInterval(async () => {
          const s = await snapshotStats(st.pc);
          if (s.rttMs !== null) iceRtts.push(s.rttMs);
        }, 1000);
        const healthT0 = performance.now();
        const staleDropStart = st.renderMode === 'canvas' ? st.canvasDropped : null;

        let pingSamples = [], xtSamples = [], caseStatus = 'done', caseErr = null;
        try {
          pingSamples = await runWsPing(runRecord.runToken, wsPingCount, 2, wsPingTimeoutMs);
          xtSamples = await runXTail(xTailCount, xTailTimeoutMs, metricKind);
          if (isCancelled()) caseStatus = 'cancelled';
          else if (document.hidden || pingSamples.length < wsPingCount + 2 || xtSamples.length < xTailCount) {
            caseStatus = document.hidden ? 'interrupted' : 'done';
          }
        } catch (err) {
          caseStatus = isCancelled() ? 'cancelled' : 'error';
          caseErr = String(err && err.message || err);
        } finally {
          clearInterval(icePoll);
          try { wsSend({ type: 'bench-stop' }); } catch { /* ignore */ }
        }
        const s1 = await snapshotStats(st.pc);
        const healthDt = performance.now() - healthT0;
        const dt = Math.max(0.001, healthDt / 1000);
        const sh = {
          avgFps: null, avgMbps: null, jbDelayMs: null, decodeMs: null,
          droppedDelta: null, freezeDelta: null, pliDelta: null, staleDroppedDelta: null,
        };
        if (s0?.v && s1?.v) {
          const v0 = s0.v, v1 = s1.v;
          const dFrames = (v1.framesDecoded || 0) - (v0.framesDecoded || 0);
          const dEmit = (v1.jitterBufferEmittedCount || 0) - (v0.jitterBufferEmittedCount || 0);
          sh.avgFps = +(dFrames / dt).toFixed(1);
          sh.avgMbps = +(8 * ((v1.bytesReceived || 0) - (v0.bytesReceived || 0)) / dt / 1e6).toFixed(2);
          sh.jbDelayMs = dEmit > 0 ? +(((v1.jitterBufferDelay || 0) - (v0.jitterBufferDelay || 0)) / dEmit * 1000).toFixed(1) : null;
          sh.decodeMs = dFrames > 0 ? +(((v1.totalDecodeTime || 0) - (v0.totalDecodeTime || 0)) / dFrames * 1000).toFixed(2) : null;
          sh.droppedDelta = (v1.framesDropped || 0) - (v0.framesDropped || 0);
          sh.freezeDelta = (v1.freezeCount || 0) - (v0.freezeCount || 0);
          sh.pliDelta = (v1.pliCount || 0) - (v0.pliCount || 0);
        }
        if (st.renderMode === 'canvas') sh.staleDroppedDelta = st.canvasDropped - staleDropStart;

        pubSess = (await getPublicSession(session.id)) || pubSess;
        const payload = {
          caseKey, orderIndex: st.orderCounter++, scenarioLabel: groupScenario,
          status: caseStatus, error: caseErr, skipReason: null,
          config,
          probeConfig: { wsPingCount, wsPingTimeoutMs, xTailCount, xTailTimeoutMs, warmupSamples: 2, postReadySettleMs: settleMs },
          metricMeta: { xTail: { metricKind }, wsPing: {} },
          rawMetrics: { wsPing: pingSamples, xTail: xtSamples },
          sessionInfo: {
            sessionId: session.id, sessionCreateToRunningMs: createToRunningMs,
            advertiseIp: pubSess?.advertiseIp ?? null,
            hostUdpPort: pubSess?.hostUdpPort ?? null,
            hello: st.hello,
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
        };
        const savedResp = await saveCaseSafe(runId, caseId, payload);
        doneCases++;
        onProgress(doneCases, totalCaseSlots);
        const savedCase = savedResp?.case || { ...payload, caseId };
        onCase(savedCase);
        if (savedCase.metrics) {
          const wsM = savedCase.metrics.wsPing || {}, xtM = savedCase.metrics.xTail || {};
          onDetail(
            `Saved ${caseId} · wsPing median ${wsM.medianOkMs ?? '—'} ms (${wsM.okCount}/${wsM.totalCount}) · ` +
            `stream tail median ${xtM.medianOkMs ?? '—'} ms (${xtM.okCount}/${xtM.totalCount})`
          );
        }
        if (caseStatus === 'cancelled') { finalStatus = 'cancelled'; break; }
        if (caseStatus === 'interrupted') {
          if (!(await waitForVisibleTab())) { finalStatus = 'cancelled'; break; }
        }
        // Release the current single-peer WS cleanly before switching render modes.
        disconnectBenchStream();
        await sleep(600);
      }

      disconnectBenchStream();
      // Keep one session per resolution group only for that group; stop before next group if not keeping sessions.
      if (!keepSessions && session?.id && gi < groups.length - 1) {
        if (createdSessionIds.delete(session.id)) await safeStopSession(session.id);
      }
    }
  } finally {
    disconnectBenchStream();
    await stopCreatedSessions();
    try {
      await api.put(`/native/admin/bench/runs/${runId}`, { status: finalStatus, finishedAt: new Date().toISOString() });
    } catch { /* ignore final update failure */ }
  }

  return { runId, status: finalStatus };
}
