import { useState, useEffect, useRef, useImperativeHandle, forwardRef } from 'react';
import api from '../hooks/useApi';

const supportsDirectCanvas = typeof window !== 'undefined' && typeof window.MediaStreamTrackProcessor !== 'undefined';

/**
 * Embedded native WebRTC stream player.
 * - canvas mode (default): MediaStreamTrackProcessor -> canvas 2d, audio on <audio> element.
 * - video mode (fallback): combined MediaStream on <video> (audio muted via element muted prop).
 * - Signaling uses a single-use ticket in Sec-WebSocket-Protocol via vnm-api + nginx.
 */
const NativePlayer = forwardRef(function NativePlayer({
  sessionId,
  renderMode = 'canvas',
  gameFps = 30,
  muted = false,
  cursorOverlay = true,
  onStatsChange,
  onStateChange,
  onError,
  onGameExit,
  onSessionEnded,
}, ref) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const audioRef = useRef(null);
  const cursorRef = useRef(null);
  const [activeMode, setActiveMode] = useState(renderMode === 'canvas' && supportsDirectCanvas ? 'canvas' : 'video');
  const [fallbackNote, setFallbackNote] = useState('');
  const [linkUrl, setLinkUrl] = useState(null);
  const [connectNonce, setConnectNonce] = useState(0);

  const activeModeRef = useRef(activeMode);
  const mutedRef = useRef(muted);
  const gameFpsRef = useRef(gameFps);
  const cursorOverlayRef = useRef(cursorOverlay);
  const onStatsRef = useRef(onStatsChange);
  const onStateRef = useRef(onStateChange);
  const onErrorRef = useRef(onError);
  const onGameExitRef = useRef(onGameExit);
  const onSessionEndedRef = useRef(onSessionEnded);

  // Live handles shared with imperative/input handlers without re-binding effects.
  const liveRef = useRef({
    ws: null,
    pc: null,
    sendInput: null,
    normPos: null,
    updateCursorPos: null,
    setCursorOver: null,
  });

  activeModeRef.current = activeMode;
  mutedRef.current = muted;
  gameFpsRef.current = gameFps;
  cursorOverlayRef.current = cursorOverlay;
  onStatsRef.current = onStatsChange;
  onStateRef.current = onStateChange;
  onErrorRef.current = onError;
  onGameExitRef.current = onGameExit;
  onSessionEndedRef.current = onSessionEnded;

  useImperativeHandle(ref, () => ({
    reconnect() {
      setConnectNonce((n) => n + 1);
    },
  }), []);

  // Mute toggle applies immediately without reconnecting.
  useEffect(() => {
    const video = videoRef.current;
    const audio = audioRef.current;
    if (activeMode === 'canvas') {
      if (video) video.muted = true;
      if (audio) { audio.muted = muted; audio.play().catch(() => {}); }
    } else {
      if (audio) { audio.pause(); audio.srcObject = null; audio.muted = true; }
      if (video) { video.muted = muted; video.play().catch(() => {}); }
    }
  }, [muted, activeMode]);

  // Live game FPS cap tuning over existing WS.
  useEffect(() => {
    const ws = liveRef.current.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'tuning', gameFps })); } catch { /* ignore */ }
    }
  }, [gameFps]);

  // Main connection lifecycle — recreated on session, render mode, or manual reconnect.
  useEffect(() => {
    let dead = false;
    let pollTimer = null;
    let statsTimer = null;
    let tuneTimer = null;
    let iceTimer = null;
    let moveTimer = null;
    let lastMoveAt = 0;
    let lastStatsSample = null;
    let ws = null;
    let pc = null;
    let endedNotified = false;
    const mediaStream = new MediaStream();
    const audioStream = new MediaStream();

    const cursorMeta = { xhot: 0, yhot: 0, scale: 1, has: false, visible: true, over: true };
    const cursorOffscreen = document.createElement('canvas');
    const cursorOffCtx = cursorOffscreen.getContext('2d');

    let currentMode = renderMode === 'canvas' && supportsDirectCanvas ? 'canvas' : 'video';
    setActiveMode(currentMode);
    activeModeRef.current = currentMode;
    setFallbackNote(renderMode === 'canvas' && !supportsDirectCanvas ? 'Canvas direct draw needs HTTPS or localhost — using Video mode.' : '');
    setLinkUrl(null);
    onStateRef.current?.('booting');

    const canvasRender = { active: false, gen: 0, reader: null, pendingFrame: null, drawScheduled: false, drawn: 0, dropped: 0 };
    const drawChannel = new MessageChannel();

    const isCanvasActive = () => currentMode === 'canvas' && canvasRender.active;

    function flushCanvasFrame() {
      if (dead || !canvasRender.active) return;
      const frame = canvasRender.pendingFrame;
      canvasRender.pendingFrame = null;
      if (!frame) return;
      try {
        const c = canvasRef.current;
        if (c) {
          const fw = frame.displayWidth || frame.codedWidth;
          const fh = frame.displayHeight || frame.codedHeight;
          if (c.width !== fw || c.height !== fh) { c.width = fw; c.height = fh; }
          c.getContext('2d').drawImage(frame, 0, 0);
          canvasRender.drawn++;
        }
      } catch { /* draw error — keep loop alive */ } finally {
        try { frame.close(); } catch { /* ignore */ }
      }
    }
    drawChannel.port1.onmessage = () => { canvasRender.drawScheduled = false; flushCanvasFrame(); };
    drawChannel.port1.start();

    function stopCanvasRender() {
      canvasRender.active = false;
      canvasRender.gen++;
      canvasRender.drawScheduled = false;
      if (canvasRender.reader) { try { canvasRender.reader.cancel().catch(() => {}); } catch { /* ignore */ } canvasRender.reader = null; }
      if (canvasRender.pendingFrame) { try { canvasRender.pendingFrame.close(); } catch { /* ignore */ } canvasRender.pendingFrame = null; }
      const c = canvasRef.current;
      if (c) { try { c.getContext('2d').clearRect(0, 0, c.width, c.height); } catch { /* ignore */ } }
    }

    function startCanvasRender(track) {
      if (!supportsDirectCanvas || !track) return false;
      stopCanvasRender();
      try {
        canvasRender.gen++;
        const gen = canvasRender.gen;
        const processor = new MediaStreamTrackProcessor({ track });
        const reader = processor.readable.getReader();
        canvasRender.reader = reader;
        canvasRender.active = true;
        (async () => {
          try {
            while (canvasRender.active && canvasRender.gen === gen && !dead) {
              const { value: frame, done } = await reader.read();
              if (done || !frame) break;
              if (!canvasRender.active || canvasRender.gen !== gen || dead) { try { frame.close(); } catch { /* ignore */ } break; }
              if (canvasRender.pendingFrame) { canvasRender.dropped++; try { canvasRender.pendingFrame.close(); } catch { /* ignore */ } }
              canvasRender.pendingFrame = frame;
              if (!canvasRender.drawScheduled) {
                canvasRender.drawScheduled = true;
                drawChannel.port2.postMessage(0);
              }
            }
          } catch { /* stream cancelled */ }
        })();
        return true;
      } catch {
        canvasRender.active = false;
        return false;
      }
    }

    function applyAudioRouting() {
      const video = videoRef.current;
      const audio = audioRef.current;
      if (!video || !audio) return;
      if (isCanvasActive()) {
        video.muted = true;
        if (audio.srcObject !== audioStream) audio.srcObject = audioStream;
        audio.muted = mutedRef.current;
        audio.play().catch(() => {});
      } else {
        audio.pause();
        audio.srcObject = null;
        audio.muted = true;
        if (video.srcObject !== mediaStream) video.srcObject = mediaStream;
        video.muted = mutedRef.current;
        video.play().catch(() => {});
      }
    }

    function activeSurfaceBox() {
      if (isCanvasActive()) {
        const c = canvasRef.current;
        if (c && c.width > 0) return { el: c, w: c.width, h: c.height };
      }
      const v = videoRef.current;
      return v ? { el: v, w: v.videoWidth || 1280, h: v.videoHeight || 720 } : null;
    }

    function updateCursorVisibility() {
      const cv = cursorRef.current;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!cv) return;
      const active = cursorOverlayRef.current && pc && pc.connectionState === 'connected' && cursorMeta.over;
      const showArt = active && cursorMeta.has && cursorMeta.visible;
      cv.style.display = showArt ? 'block' : 'none';
      const hideNative = Boolean(active && cursorMeta.has);
      if (video) video.classList.toggle('custom-cursor-on', hideNative && !isCanvasActive());
      if (canvas) canvas.classList.toggle('custom-cursor-on', hideNative && isCanvasActive());
    }

    function updateCursorPosition(clientX, clientY) {
      const cv = cursorRef.current;
      const box = activeSurfaceBox();
      if (!cv || !box) return;
      const r = box.el.getBoundingClientRect();
      const scale = (Math.min(r.width / (box.w || 1280), r.height / (box.h || 720)) || 1);
      cursorMeta.scale = scale;
      const scX = cursorMeta.xhot * scale;
      const scY = cursorMeta.yhot * scale;
      cv.style.transform = `translate(${clientX - r.left - scX}px, ${clientY - r.top - scY}px)`;
      updateCursorVisibility();
    }

    function handleCursorShape(msg) {
      cursorMeta.visible = msg.visible !== false;
      if (!msg.width || !msg.height || !msg.rgba) { cursorMeta.has = false; updateCursorVisibility(); return; }
      cursorMeta.xhot = msg.xhot || 0;
      cursorMeta.yhot = msg.yhot || 0;
      cursorOffscreen.width = msg.width;
      cursorOffscreen.height = msg.height;
      try {
        const bin = atob(msg.rgba);
        const arr = new Uint8ClampedArray(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        cursorOffCtx.putImageData(new ImageData(arr, msg.width, msg.height), 0, 0);
        const cv = cursorRef.current;
        if (!cv) return;
        const scale = cursorMeta.scale || 1;
        const dispW = Math.max(1, Math.round(msg.width * scale));
        const dispH = Math.max(1, Math.round(msg.height * scale));
        cv.width = dispW; cv.height = dispH;
        cv.style.width = `${dispW}px`; cv.style.height = `${dispH}px`;
        const ctx = cv.getContext('2d');
        ctx.clearRect(0, 0, dispW, dispH);
        ctx.drawImage(cursorOffscreen, 0, 0, dispW, dispH);
        cursorMeta.has = true;
        updateCursorVisibility();
      } catch { /* malformed cursor image */ }
    }

    function normPos(e) {
      const box = activeSurfaceBox();
      if (!box) return { nx: 0, ny: 0 };
      const r = box.el.getBoundingClientRect();
      const vw = box.w || 1280;
      const vh = box.h || 720;
      const scale = Math.min(r.width / vw, r.height / vh) || 1;
      const dispW = vw * scale, dispH = vh * scale;
      const ox = r.left + (r.width - dispW) / 2, oy = r.top + (r.height - dispH) / 2;
      return {
        nx: Math.min(1, Math.max(0, (e.clientX - ox) / dispW)),
        ny: Math.min(1, Math.max(0, (e.clientY - oy) / dispH)),
      };
    }

    function sendInput(event) {
      if (!pc || pc.connectionState !== 'connected') return;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (event.kind === 'mousemove') {
        const now = performance.now();
        if (now - lastMoveAt < 12) {
          const copy = event;
          clearTimeout(moveTimer);
          moveTimer = setTimeout(() => {
            moveTimer = null;
            if (!dead && ws && ws.readyState === WebSocket.OPEN && pc && pc.connectionState === 'connected') {
              lastMoveAt = performance.now();
              try { ws.send(JSON.stringify({ type: 'input', event: copy })); } catch { /* ignore */ }
            }
          }, 12);
          return;
        }
        lastMoveAt = now;
      } else if (event.kind === 'mousedown') {
        clearTimeout(moveTimer);
        moveTimer = null;
      }
      try { ws.send(JSON.stringify({ type: 'input', event })); } catch { /* ignore */ }
    }

    liveRef.current = {
      ws: null,
      pc: null,
      sendInput,
      normPos,
      updateCursorPos: (x, y) => { cursorMeta.over = true; updateCursorPosition(x, y); },
      setCursorOver: (over) => { cursorMeta.over = over; updateCursorVisibility(); },
    };

    const debugHandle = { sessionId, state: 'booting', mode: currentMode, get drawn() { return canvasRender.drawn; }, get pcState() { return pc ? pc.connectionState : null; }, get wsReady() { return ws ? ws.readyState : -1; } };
    window.__vnmNativePlayer = debugHandle;

    function notifyEnded(reason) {
      if (dead || endedNotified) return;
      endedNotified = true;
      debugHandle.state = 'ended';
      debugHandle.endReason = reason;
      try { ws?.close(); } catch { /* ignore */ }
      onSessionEndedRef.current?.(reason);
    }

    async function pollUntilRunning() {
      // Cold runtime image builds can take several minutes; session row already
      // exists once create returns, so wait patiently and fail on real errors.
      const deadline = Date.now() + 900_000;
      while (!dead && Date.now() < deadline) {
        try {
          const s = await api.get(`/native/sessions/${sessionId}`);
          if (dead) return;
          if (s.status === 'stopped' || s.status === 'exited' || s.status === 'error') {
            throw new Error(s.error || 'Native session stopped before the stream could connect.');
          }
          if (s.status === 'running') return;
        } catch (err) {
          if (dead) return;
          if (err.status && err.status < 500) throw err;
        }
        await new Promise((resolve) => { pollTimer = setTimeout(resolve, 2000); });
      }
      if (!dead) throw new Error('Timed out waiting for the native game container to become ready.');
    }

    async function run() {
      try {
        await pollUntilRunning();
        if (dead) return;
        debugHandle.state = 'connecting';
        onStateRef.current?.('connecting');

        let ticketData = null;
        for (let attempt = 0; ; attempt += 1) {
          try {
            ticketData = await api.post(`/native/sessions/${sessionId}/signal-ticket`, {});
            break;
          } catch (err) {
            const transient = !err.status || err.status === 502 || err.status === 503 || err.status === 504;
            if (!transient || attempt >= 4 || dead) throw err;
            await new Promise((resolve) => { pollTimer = setTimeout(resolve, 2000); });
          }
        }
        if (dead) return;
        const { ticket, path } = ticketData;

        pc = new RTCPeerConnection({ iceServers: [] });
        liveRef.current.pc = pc;

        pc.ontrack = (e) => {
          if (dead) return;
          if (!mediaStream.getTracks().includes(e.track)) mediaStream.addTrack(e.track);
          if (e.track.kind === 'video') {
            if (currentMode === 'canvas') {
              if (startCanvasRender(e.track)) {
                if (videoRef.current) videoRef.current.srcObject = null;
                setActiveMode('canvas');
                activeModeRef.current = 'canvas';
                debugHandle.mode = 'canvas';
              } else {
                currentMode = 'video';
                setActiveMode('video');
                activeModeRef.current = 'video';
                debugHandle.mode = 'video';
                setFallbackNote('Canvas direct draw was unavailable — switched to Video mode.');
                applyAudioRouting();
              }
            } else {
              applyAudioRouting();
            }
            updateCursorVisibility();
          } else if (e.track.kind === 'audio') {
            if (!audioStream.getTracks().includes(e.track)) audioStream.addTrack(e.track);
            applyAudioRouting();
          }
        };

        pc.addTransceiver('video', { direction: 'recvonly' });
        pc.addTransceiver('audio', { direction: 'recvonly' });

        pc.onconnectionstatechange = () => {
          if (dead || endedNotified || !pc) return;
          const st = pc.connectionState;
          if (st === 'connected') {
            debugHandle.state = 'connected';
            applyAudioRouting();
            updateCursorVisibility();
            onStateRef.current?.('connected');
          } else if (st === 'failed' || st === 'disconnected') {
            debugHandle.state = st;
            onStateRef.current?.('disconnected');
          } else if (st === 'closed') {
            debugHandle.state = 'closed';
            onStateRef.current?.('disconnected');
          }
        };

        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(`${wsProto}//${window.location.host}${path}`, ['vnm-native', `ticket.${ticket}`]);
        liveRef.current.ws = ws;

        ws.onopen = async () => {
          if (dead) return;
          try {
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            if (pc.iceGatheringState !== 'complete') {
              await new Promise((resolve) => {
                const check = () => {
                  if (pc.iceGatheringState === 'complete') {
                    clearTimeout(iceTimer);
                    pc.removeEventListener('icegatheringstatechange', check);
                    resolve();
                  }
                };
                iceTimer = setTimeout(resolve, 4000);
                pc.addEventListener('icegatheringstatechange', check);
                check();
              });
            }
            if (!dead && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'offer', sdp: pc.localDescription.sdp }));
            }
          } catch (err) {
            onErrorRef.current?.(`Offer failed: ${err.message || err}`);
          }
        };

        ws.onmessage = async (ev) => {
          if (dead) return;
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'answer' && pc) {
              await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
              tuneTimer = setTimeout(() => {
                if (!dead && ws && ws.readyState === WebSocket.OPEN) {
                  try { ws.send(JSON.stringify({ type: 'tuning', gameFps: gameFpsRef.current })); } catch { /* ignore */ }
                }
              }, 300);
            } else if (msg.type === 'hello') {
              debugHandle.hello = msg;
            } else if (msg.type === 'cursor') {
              handleCursorShape(msg);
            } else if (msg.type === 'link' && typeof msg.url === 'string' && /^https?:\/\//i.test(msg.url)) {
              setLinkUrl(msg.url);
            } else if (msg.type === 'game-exit') {
              onGameExitRef.current?.(msg.code);
            } else if (msg.type === 'session-takeover') {
              notifyEnded('takeover');
            } else if (msg.type === 'session-ended') {
              notifyEnded(msg.reason || 'user');
            }
          } catch { /* ignore malformed signaling message */ }
        };

        ws.onclose = (ev) => {
          if (dead) return;
          if (ev.code === 4420) { notifyEnded('takeover'); return; }
          if (ev.code === 4423) { notifyEnded('admin'); return; }
          if (ev.code === 4424) { notifyEnded('idle'); return; }
          if (ev.code === 4425) { notifyEnded('user'); return; }
          debugHandle.state = 'disconnected';
          onStateRef.current?.('disconnected');
          if (ev.code === 4401 || ev.code === 1008) {
            onErrorRef.current?.('Signaling ticket was rejected or expired. Click Reconnect to try again.');
          } else if (ev.code === 4409) {
            onErrorRef.current?.('The game container is not ready to stream. Wait a moment, then click Reconnect.');
          }
        };
        ws.onerror = () => { /* surfaced via onclose */ };

        statsTimer = setInterval(async () => {
          if (dead || !pc) return;
          try {
            const stats = await pc.getStats();
            let v = null, pair = null, localCand = null, remoteCand = null;
            const byId = new Map();
            stats.forEach((s) => { byId.set(s.id, s); });
            stats.forEach((s) => {
              if (s.type === 'inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) v = s;
              if (s.type === 'candidate-pair' && s.state === 'succeeded' && s.nominated) pair = s;
            });
            if (!v) return;
            if (pair) {
              localCand = byId.get(pair.localCandidateId);
              remoteCand = byId.get(pair.remoteCandidateId);
            }
            const now = performance.now();
            let fps = null, mbps = null;
            if (lastStatsSample) {
              const dt = (now - lastStatsSample.now) / 1000;
              if (dt > 0) {
                fps = Math.round(((v.framesDecoded || 0) - lastStatsSample.frames) / dt);
                mbps = +(8 * ((v.bytesReceived || 0) - lastStatsSample.bytes) / dt / 1e6).toFixed(2);
              }
            }
            lastStatsSample = { now, frames: v.framesDecoded || 0, bytes: v.bytesReceived || 0 };
            onStatsRef.current?.({
              fps,
              mbps,
              rttMs: pair && pair.currentRoundTripTime !== undefined ? Math.round(pair.currentRoundTripTime * 1000) : null,
              iceLocalType: localCand?.candidateType || null,
              iceRemoteType: remoteCand?.candidateType || null,
              mode: isCanvasActive() ? 'canvas' : 'video',
              hello: debugHandle.hello || null,
            });
          } catch { /* getStats race on close */ }
        }, 2000);
      } catch (err) {
        if (dead) return;
        debugHandle.state = 'error';
        onStateRef.current?.('error');
        onErrorRef.current?.(err.message || 'Failed to connect native stream.');
      }
    }

    run();

    return () => {
      dead = true;
      clearTimeout(pollTimer);
      clearInterval(statsTimer);
      clearTimeout(tuneTimer);
      clearTimeout(iceTimer);
      clearTimeout(moveTimer);
      stopCanvasRender();
      try { drawChannel.port1.onmessage = null; drawChannel.port1.close(); drawChannel.port2.close(); } catch { /* ignore */ }
      liveRef.current.ws = null;
      liveRef.current.pc = null;
      if (ws) { try { ws.close(); } catch { /* ignore */ } }
      if (pc) { try { pc.close(); } catch { /* ignore */ } }
      const audio = audioRef.current;
      if (audio) { audio.pause(); audio.srcObject = null; }
      const video = videoRef.current;
      if (video) { video.srcObject = null; video.classList.remove('custom-cursor-on'); }
      if (canvasRef.current) canvasRef.current.classList.remove('custom-cursor-on');
      const cursor = cursorRef.current;
      if (cursor) cursor.style.display = 'none';
      if (window.__vnmNativePlayer === debugHandle) delete window.__vnmNativePlayer;
    };
  }, [sessionId, renderMode, connectNonce]);

  // Input bindings on stage surfaces (bound once per mount; use liveRef handles).
  const bindSurfaceRef = useRef(null);

  useEffect(() => {
    const stage = bindSurfaceRef.current;
    if (!stage) return;

    const onMouseMove = (e) => {
      liveRef.current.updateCursorPos?.(e.clientX, e.clientY);
      liveRef.current.sendInput?.({ kind: 'mousemove', ...liveRef.current.normPos(e) });
    };
    const onMouseEnter = (e) => { liveRef.current.updateCursorPos?.(e.clientX, e.clientY); };
    const onMouseLeave = () => { liveRef.current.setCursorOver?.(false); };
    const onMouseDown = (e) => {
      e.preventDefault();
      const btn = e.button === 0 ? 1 : e.button === 1 ? 2 : 3;
      liveRef.current.sendInput?.({ kind: 'mousemove', ...liveRef.current.normPos(e) });
      liveRef.current.sendInput?.({ kind: 'mousedown', button: btn, ...liveRef.current.normPos(e) });
    };
    const onMouseUp = (e) => {
      e.preventDefault();
      const btn = e.button === 0 ? 1 : e.button === 1 ? 2 : 3;
      liveRef.current.sendInput?.({ kind: 'mouseup', button: btn, ...liveRef.current.normPos(e) });
    };
    const onContextMenu = (e) => e.preventDefault();
    const onWheel = (e) => { e.preventDefault(); liveRef.current.sendInput?.({ kind: 'wheel', deltaY: e.deltaY }); };

    // Touch: tap = click, drag = move cursor + hold left button.
    let touchActive = false;
    const onTouchStart = (e) => {
      if (e.touches.length !== 1) return;
      e.preventDefault();
      touchActive = true;
      const t = e.touches[0];
      const pt = { clientX: t.clientX, clientY: t.clientY };
      liveRef.current.updateCursorPos?.(t.clientX, t.clientY);
      liveRef.current.sendInput?.({ kind: 'mousemove', ...liveRef.current.normPos(pt) });
      liveRef.current.sendInput?.({ kind: 'mousedown', button: 1, ...liveRef.current.normPos(pt) });
    };
    const onTouchMove = (e) => {
      if (!touchActive || e.touches.length !== 1) return;
      e.preventDefault();
      const t = e.touches[0];
      const pt = { clientX: t.clientX, clientY: t.clientY };
      liveRef.current.updateCursorPos?.(t.clientX, t.clientY);
      liveRef.current.sendInput?.({ kind: 'mousemove', ...liveRef.current.normPos(pt) });
    };
    const onTouchEnd = (e) => {
      if (!touchActive) return;
      e.preventDefault();
      touchActive = false;
      const t = e.changedTouches[0];
      const pt = t ? { clientX: t.clientX, clientY: t.clientY } : { clientX: 0, clientY: 0 };
      liveRef.current.sendInput?.({ kind: 'mouseup', button: 1, ...liveRef.current.normPos(pt) });
    };

    const isTextTarget = (target) => {
      const tag = (target && target.tagName) || '';
      return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || (target && target.isContentEditable);
    };
    const onKeyDown = (e) => {
      if (isTextTarget(e.target) || e.metaKey || e.ctrlKey || e.repeat) return;
      e.preventDefault();
      liveRef.current.sendInput?.({ kind: 'keydown', key: e.key });
    };
    const onKeyUp = (e) => {
      if (isTextTarget(e.target) || e.metaKey || e.ctrlKey) return;
      e.preventDefault();
      liveRef.current.sendInput?.({ kind: 'keyup', key: e.key });
    };

    stage.addEventListener('mousemove', onMouseMove);
    stage.addEventListener('mouseenter', onMouseEnter);
    stage.addEventListener('mouseleave', onMouseLeave);
    stage.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mouseup', onMouseUp);
    stage.addEventListener('contextmenu', onContextMenu);
    stage.addEventListener('wheel', onWheel, { passive: false });
    stage.addEventListener('touchstart', onTouchStart, { passive: false });
    stage.addEventListener('touchmove', onTouchMove, { passive: false });
    stage.addEventListener('touchend', onTouchEnd, { passive: false });
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);

    const video = videoRef.current;
    const onVideoPause = () => {
      if (activeModeRef.current !== 'canvas') {
        if (video && liveRef.current.pc && liveRef.current.pc.connectionState !== 'closed') video.play().catch(() => {});
      }
    };
    video?.addEventListener('pause', onVideoPause);

    return () => {
      stage.removeEventListener('mousemove', onMouseMove);
      stage.removeEventListener('mouseenter', onMouseEnter);
      stage.removeEventListener('mouseleave', onMouseLeave);
      stage.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mouseup', onMouseUp);
      stage.removeEventListener('contextmenu', onContextMenu);
      stage.removeEventListener('wheel', onWheel);
      stage.removeEventListener('touchstart', onTouchStart);
      stage.removeEventListener('touchmove', onTouchMove);
      stage.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      video?.removeEventListener('pause', onVideoPause);
    };
  }, []);

  return (
    <div ref={bindSurfaceRef} className="relative w-full h-full bg-black overflow-hidden select-none flex items-center justify-center" data-testid="native-stage">
      <style>{'.vnm-native-surface.custom-cursor-on { cursor: none !important; }'}</style>
      <video
        ref={videoRef}
        autoPlay
        playsInline
        controls={false}
        className="vnm-native-surface"
        style={{
          display: activeMode === 'video' ? 'block' : 'none',
          width: '100%', height: '100%', maxWidth: '100%', maxHeight: '100%', objectFit: 'contain',
        }}
      />
      <canvas
        ref={canvasRef}
        className="vnm-native-surface"
        data-testid="native-canvas"
        style={{
          display: activeMode === 'canvas' ? 'block' : 'none',
          width: '100%', height: '100%', maxWidth: '100%', maxHeight: '100%', objectFit: 'contain',
        }}
      />
      <audio ref={audioRef} />
      <canvas ref={cursorRef} className="pointer-events-none absolute left-0 top-0 hidden" />

      {fallbackNote && (
        <div className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 px-3 py-1.5 rounded-full bg-black/75 text-amber-200 text-xs border border-amber-500/30">
          {fallbackNote}
        </div>
      )}

      {linkUrl && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-20 max-w-[92%] bg-gray-900/95 border border-gray-700 rounded-xl px-4 py-3 text-sm text-white shadow-xl flex items-center gap-3" onMouseDown={(e) => e.stopPropagation()}>
          <span className="truncate max-w-xs text-gray-200">{linkUrl}</span>
          <a href={linkUrl} target="_blank" rel="noopener noreferrer" className="px-3 py-1 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold whitespace-nowrap">
            Open external link ↗
          </a>
          <button onClick={() => setLinkUrl(null)} className="text-gray-400 hover:text-white px-1" aria-label="Dismiss link">✕</button>
        </div>
      )}
    </div>
  );
});

export default NativePlayer;
