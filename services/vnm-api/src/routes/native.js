import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import WebSocket from 'ws';
import { createNativeClient, nativeWebSocketUpstreamUrl } from '../services/nativeClient.js';
import { stageNativePatches, removeNativePatchStage, cleanOrphanedNativeStages } from '../services/nativePatches.js';

const TICKET_TTL_MS = 60_000;
const TICKET_MAP_CAP = 5000;

// WeakMaps avoid mutating Fastify instance after server start (FST_ERR_DEC_AFTER_START).
const clientsByApp = new WeakMap();
const ticketsByApp = new WeakMap();
const lastOrphanCleanByApp = new WeakMap();
const TERMINAL_SESSION_STATUSES = new Set(['stopped', 'exited', 'error']);

function getClient(fastify) {
  if (fastify.nativeClient) return fastify.nativeClient;
  if (!clientsByApp.has(fastify)) {
    clientsByApp.set(fastify, createNativeClient({
      baseUrl: fastify.nativeConfig?.url || process.env.VNM_NATIVE_URL || 'http://vnm-native:8080',
      internalToken: fastify.nativeConfig?.internalToken ?? process.env.NATIVE_INTERNAL_TOKEN ?? '',
    }));
  }
  return clientsByApp.get(fastify);
}

function getTicketMap(fastify) {
  if (!ticketsByApp.has(fastify)) ticketsByApp.set(fastify, new Map());
  return ticketsByApp.get(fastify);
}

export function redeemWsTicket(fastify, ticket, sessionId, nowMs = Date.now()) {
  if (!ticket || typeof ticket !== 'string') return null;
  const map = getTicketMap(fastify);
  const entry = map.get(ticket);
  // Delete immediately so ticket is single-use even on mismatch/expiry.
  if (entry) map.delete(ticket);
  if (!entry) return null;
  if (entry.expiresAt <= nowMs) return null;
  if (entry.sessionId !== sessionId) return null;
  return entry;
}

function mintTicket(fastify, sessionId, userId) {
  const map = getTicketMap(fastify);
  const now = Date.now();
  for (const [k, v] of map.entries()) {
    if (v.expiresAt <= now) map.delete(k);
  }
  while (map.size >= TICKET_MAP_CAP) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  const ticket = randomBytes(24).toString('hex');
  map.set(ticket, { sessionId, userId, expiresAt: now + TICKET_TTL_MS });
  return ticket;
}

function parseTicketFromSubprotocol(headerValue) {
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : String(headerValue || '');
  const parts = raw.split(',').map(p => p.trim()).filter(Boolean);
  if (!parts.includes('vnm-native')) return null;
  const t = parts.find(p => p.startsWith('ticket.'));
  if (!t) return null;
  const token = t.slice('ticket.'.length);
  return /^[a-f0-9]{48}$/.test(token) ? token : null;
}

function isValidWireCloseCode(code) {
  return code === 1000 || code === 1001 || (code >= 3000 && code <= 4999);
}

function safeCloseCode(code, fallback = 1011) {
  return isValidWireCloseCode(code) ? code : fallback;
}

function publicSession(row, live) {
  const liveStatus = live?.status;
  return {
    id: row.id,
    gameId: row.gameId,
    userId: row.userId,
    status: liveStatus || row.status,
    stopReason: live?.stopReason || row.stopReason || null,
    resolution: live?.resolution || row.resolution,
    gameFps: live?.gameFps ?? row.gameFps,
    bitrateMbps: live?.bitrateMbps ?? row.bitrateMbps,
    skipSplash: row.skipSplash,
    patchCount: live?.patchCount ?? row.patchCount ?? 0,
    hostUdpPort: live?.hostUdpPort ?? row.hostUdpPort ?? null,
    activeStreams: live?.activeStreams ?? null,
    error: live?.error || null,
    advertiseIp: live?.advertiseIp || null,
    createdAt: row.createdAt,
    lastViewerAt: row.lastViewerAt,
  };
}

function isSessionLive(row) {
  return row && row.status !== 'stopped' && row.status !== 'exited' && row.status !== 'error';
}

/**
 * Resolve safe library subpath, Linux launch script and capability for a game.
 */
export function resolveNativeGameTarget(game, gamesPath) {
  const root = resolve(gamesPath);
  const gameDir = resolve(game.directoryPath || '');
  const rel = relative(root, gameDir);
  if (!rel || rel.startsWith('..') || rel.split(sep).includes('..') || resolve(root, rel) !== gameDir) {
    return { error: 'Game directory is outside the configured games path.' };
  }
  const subdir = rel.split(sep).join('/');

  let report = null;
  try {
    report = game.webPreflightJson ? JSON.parse(game.webPreflightJson) : null;
  } catch {
    report = null;
  }
  const ns = report?.nativeStream || {};

  // Ground truth on filesystem when /games is mounted on vnm-api.
  const gameDirExists = existsSync(gameDir);
  const hasLinuxDir = existsSync(join(gameDir, 'lib', 'linux-x86_64'));
  if (gameDirExists && !hasLinuxDir) {
    return { error: 'Game does not ship a native Linux runtime.' };
  }
  if (!gameDirExists && ns.suitableForNativeStream !== true) {
    return { error: 'Game directory not accessible on API container and preflight not native-capable.' };
  }

  let script = (typeof ns.launchScript === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}\.sh$/.test(ns.launchScript)) ? ns.launchScript : null;
  if (!script) {
    try {
      script = readdirSync(gameDir).filter(f => /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}\.sh$/.test(f)).sort()[0] || null;
    } catch {
      script = null;
    }
  }
  if (!script) return { error: 'No Linux .sh launch script found for this game.' };
  if (gameDirExists && !existsSync(join(gameDir, script))) {
    return { error: 'Linux launch script missing on disk.' };
  }
  return {
    subdir,
    launchScript: script,
    warning: Number(ns.windowsOnlyNativePlugins || 0) > 0 ? 'Game contains Windows-only native plugins; native behavior may differ.' : null,
  };
}

export function nativeGameCapability(game) {
  if (!game?.webPreflightJson) return { nativeCapable: null, nativeStreamWarning: false };
  try {
    const ns = JSON.parse(game.webPreflightJson)?.nativeStream;
    if (!ns || typeof ns.suitableForNativeStream !== 'boolean') return { nativeCapable: null, nativeStreamWarning: false };
    return { nativeCapable: ns.suitableForNativeStream, nativeStreamWarning: Number(ns.windowsOnlyNativePlugins || 0) > 0 };
  } catch {
    return { nativeCapable: null, nativeStreamWarning: false };
  }
}

export default async function nativeRoutes(fastify) {
  const getGamesPath = () => fastify.nativeConfig?.gamesPath || process.env.GAMES_PATH || '/games';
  const isEnabled = () => fastify.nativeConfig?.enabled ?? (process.env.VNM_NATIVE_ENABLED === 'true');

  const disabledReply = (reply) => reply.code(503).send({
    code: 'NATIVE_DISABLED',
    message: 'Native streaming is not enabled on this server.',
  });

  const findOwnedSession = async (request, reply) => {
    const row = await fastify.prisma.nativeSession.findUnique({ where: { id: request.params.sessionId } });
    // Uniform 404 for missing or other-user sessions so IDs cannot be probed.
    if (!row || (row.userId !== request.user?.userId && request.user?.role !== 'admin')) {
      reply.code(404).send({ code: 'SESSION_NOT_FOUND', message: 'Session not found.' });
      return null;
    }
    return row;
  };

  const reconcileRows = async (rows, liveItems) => {
    // Periodically sweep unreferenced staging dirs (>15 min old) without needing an API restart.
    const nowMs = Date.now();
    if (nowMs - (lastOrphanCleanByApp.get(fastify) || 0) > 10 * 60_000) {
      lastOrphanCleanByApp.set(fastify, nowMs);
      cleanOrphanedNativeStages(fastify.prisma, (liveItems || []).map(s => s.patchBundleId).filter(Boolean)).catch(() => {});
    }

    const liveById = new Map((liveItems || []).map(s => [s.id, s]));
    const now = Date.now();
    const out = [];
    for (const row of rows) {
      const live = liveById.get(row.id);
      // Grace window for freshly created 'starting' rows: supervisor may still be
      // building/pulling runtime image before registering session. Never sweep
      // their patch stage out from under an in-flight create.
      const youngStarting = row.status === 'starting' && (now - new Date(row.createdAt).getTime() < 15 * 60_000);
      const deadTransition = (!live && isSessionLive(row) && !youngStarting) || (live && TERMINAL_SESSION_STATUSES.has(live.status) && isSessionLive(row));
      const orphanTokenOnDeadRow = !isSessionLive(row) && Boolean(row.patchStageToken);
      if (deadTransition || orphanTokenOnDeadRow) {
        if (row.patchStageToken) await removeNativePatchStage(row.patchStageToken).catch(() => {});
        const nextStatus = !live && isSessionLive(row) ? 'stopped' : (live ? live.status : row.status);
        const updated = await fastify.prisma.nativeSession.update({
          where: { id: row.id },
          data: {
            status: nextStatus,
            patchStageToken: null,
            ...(nextStatus !== row.status ? { stoppedAt: new Date() } : {}),
            ...(live?.lastViewerAt ? { lastViewerAt: new Date(live.lastViewerAt * 1000) } : {}),
          },
        }).catch(() => ({ ...row, status: nextStatus, patchStageToken: null }));
        out.push(updated);
      } else if (live && live.status !== row.status) {
        const updated = await fastify.prisma.nativeSession.update({
          where: { id: row.id },
          data: { status: live.status, lastViewerAt: live.lastViewerAt ? new Date(live.lastViewerAt * 1000) : row.lastViewerAt },
        }).catch(() => ({ ...row, status: live.status }));
        out.push(updated);
      } else {
        out.push(row);
      }
    }
    return out;
  };

  fastify.get('/native/status', async (request, reply) => {
    if (!isEnabled()) return { enabled: false, nativeAllowed: false, supervisor: 'disabled' };
    const dbUser = await fastify.prisma.user.findUnique({
      where: { id: request.user.userId },
      select: { nativeStreamAllowed: true, role: true },
    });
    const nativeAllowed = dbUser ? (dbUser.nativeStreamAllowed !== false || dbUser.role === 'admin') : Boolean(request.user.nativeStreamAllowed);
    let supervisor = 'unavailable';
    let info = null;
    try {
      info = await getClient(fastify).health();
      supervisor = info?.status || 'ok';
    } catch {
      supervisor = 'unavailable';
    }
    return {
      enabled: true,
      nativeAllowed,
      supervisor,
      maxSessions: info?.maxSessions ?? null,
      userMaxSessions: info?.userMaxSessions ?? null,
      // Sanitized runtime image build state so launch UI can show real progress
      // during cold runtime image builds instead of an opaque Starting spinner.
      runtimeImage: info?.runtimeImageState
        ? { status: info.runtimeImageState.status || null, result: info.runtimeImageState.result || null }
        : null,
    };
  });

  fastify.get('/native/sessions', async (request, reply) => {
    if (!isEnabled()) return disabledReply(reply);
    const rows = await fastify.prisma.nativeSession.findMany({
      where: request.user.role === 'admin' && request.query?.all === 'true' ? {} : { userId: request.user.userId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    let liveItems = [];
    try { liveItems = (await getClient(fastify).listSessions()).items || []; } catch { liveItems = null; }
    const reconciled = liveItems ? await reconcileRows(rows, liveItems) : rows;
    const liveById = new Map((liveItems || []).map(s => [s.id, s]));
    return { items: reconciled.map(r => publicSession(r, liveById.get(r.id))) };
  });

  fastify.get('/native/sessions/:sessionId', async (request, reply) => {
    const row = await findOwnedSession(request, reply);
    if (!row) return;
    let live = null;
    try { live = await getClient(fastify).getSession(row.id); } catch (err) {
      if (err.statusCode === 404) {
        await removeNativePatchStage(row.patchStageToken).catch(() => {});
        const updated = await fastify.prisma.nativeSession.update({
          where: { id: row.id },
          data: { status: 'stopped', stoppedAt: new Date(), patchStageToken: null },
        }).catch(() => ({ ...row, status: 'stopped' }));
        return publicSession(updated, null);
      }
    }
    return publicSession(row, live);
  });

  fastify.post('/native/sessions', {
    config: { rateLimit: { max: 10, timeWindow: '5 minutes' } },
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['gameId'],
        properties: {
          gameId: { type: 'string', pattern: '^[a-f0-9]{32}$' },
          resolution: { type: 'string', enum: ['1920x1080', '1280x720'] },
          gameFps: { type: 'integer', minimum: 15, maximum: 60 },
          bitrateMbps: { type: 'number', minimum: 2, maximum: 40 },
          skipSplash: { type: 'boolean' },
        },
      },
    },
  }, async (request, reply) => {
    if (!isEnabled()) return disabledReply(reply);
    const dbUser = await fastify.prisma.user.findUnique({
      where: { id: request.user.userId },
      select: { nativeStreamAllowed: true, role: true },
    });
    const allowed = dbUser ? (dbUser.nativeStreamAllowed !== false || dbUser.role === 'admin') : Boolean(request.user.nativeStreamAllowed);
    if (!allowed) {
      return reply.code(403).send({ code: 'NATIVE_STREAMING_DISABLED', message: 'Native streaming is disabled for your account.' });
    }

    const { gameId } = request.body;
    const resolution = request.body.resolution || '1920x1080';
    const gameFps = request.body.gameFps ?? 30;
    const bitrateMbps = request.body.bitrateMbps ?? 12;
    const skipSplash = request.body.skipSplash ?? true;

    const game = await fastify.prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return reply.code(404).send({ code: 'GAME_NOT_FOUND', message: 'Game not found.' });

    const target = resolveNativeGameTarget(game, getGamesPath());
    if (target.error) {
      return reply.code(400).send({ code: 'NATIVE_UNSUPPORTED', message: target.error });
    }

    const client = getClient(fastify);
    // Reconcile DB rows for this user+game against live supervisor state.
    let liveItems = [];
    try {
      liveItems = (await client.listSessions()).items || [];
      const myGameRows = await fastify.prisma.nativeSession.findMany({
        where: { userId: request.user.userId, gameId, status: { in: ['starting', 'running'] } },
      });
      const liveIds = new Set(liveItems.map(s => s.id));
      for (const r of myGameRows) {
        const youngStarting = r.status === 'starting' && (Date.now() - new Date(r.createdAt).getTime() < 15 * 60_000);
        if (!liveIds.has(r.id) && !youngStarting) {
          await removeNativePatchStage(r.patchStageToken).catch(() => {});
          await fastify.prisma.nativeSession.update({
            where: { id: r.id },
            data: { status: 'stopped', stoppedAt: new Date(), patchStageToken: null },
          }).catch(() => {});
        }
      }
      const already = liveItems.find(s => s.userId === request.user.userId && s.gameId === gameId && s.status !== 'stopped' && s.status !== 'exited');
      if (already) {
        return reply.code(409).send({ code: 'SESSION_ALREADY_RUNNING', message: 'This game already has a running native session.', existingSessionId: already.id });
      }
    } catch (err) {
      if (err.code !== 'NATIVE_UNAVAILABLE') {
        return reply.code(err.statusCode || 503).send({ code: err.code || 'NATIVE_SUPERVISOR_ERROR', message: err.message });
      }
      return reply.code(503).send({ code: 'NATIVE_UNAVAILABLE', message: 'Native supervisor is unreachable.' });
    }

    let staged = { token: null, patchCount: 0 };
    try {
      staged = await stageNativePatches(fastify.prisma, game);
    } catch (err) {
      return reply.code(err.statusCode || 409).send({ code: err.code || 'PATCH_STAGE_FAILED', message: err.message });
    }

    try {
      const created = await client.createSession({
        gameId,
        userId: request.user.userId,
        title: game.vndbTitle || game.extractedTitle || game.directoryName || 'Game',
        librarySubdir: target.subdir,
        launchScript: target.launchScript,
        resolution,
        gameFps,
        bitrateMbps,
        skipSplash,
        ...(staged.token ? { patchBundleId: staged.token, patchCount: staged.patchCount } : {}),
      });
      const row = await fastify.prisma.nativeSession.create({
        data: {
          id: created.id,
          userId: request.user.userId,
          gameId,
          status: created.status || 'starting',
          resolution: created.resolution || resolution,
          gameFps: created.gameFps ?? gameFps,
          bitrateMbps: created.bitrateMbps ?? bitrateMbps,
          skipSplash: created.skipSplash ?? skipSplash,
          patchCount: created.patchCount ?? staged.patchCount ?? 0,
          patchStageToken: staged.token || null,
          hostUdpPort: created.hostUdpPort ?? null,
        },
      });
      return reply.code(201).send(publicSession(row, created));
    } catch (err) {
      // On client timeout supervisor may still be creating the container using this
      // bundle — leave it for live-aware orphan sweep instead of deleting underneath it.
      if (err.code !== 'NATIVE_TIMEOUT') {
        await removeNativePatchStage(staged.token).catch(() => {});
      }
      return reply.code(err.statusCode || 500).send({
        code: err.existingSessionId ? 'SESSION_ALREADY_RUNNING' : (err.code || 'NATIVE_LAUNCH_FAILED'),
        message: err.message || 'Failed to start native session.',
        ...(err.existingSessionId ? { existingSessionId: err.existingSessionId } : {}),
      });
    }
  });

  for (const method of ['POST', 'DELETE']) {
    fastify.route({
      method,
      url: '/native/sessions/:sessionId/stop',
      handler: async (request, reply) => {
        const row = await findOwnedSession(request, reply);
        if (!row) return;
        try {
          await getClient(fastify).stopSession(row.id, 'user');
        } catch (err) {
          if (err.statusCode !== 404) {
            return reply.code(err.statusCode || 502).send({ code: err.code || 'NATIVE_STOP_FAILED', message: err.message });
          }
        }
        await fastify.prisma.nativeSession.update({
          where: { id: row.id },
          data: { status: 'stopped', stopReason: 'user', stoppedAt: new Date(), patchStageToken: null },
        }).catch(() => {});
        await removeNativePatchStage(row.patchStageToken).catch(() => {});
        return { status: 'stopped' };
      },
    });
  }

  fastify.post('/native/sessions/:sessionId/signal-ticket', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    if (!isEnabled()) return disabledReply(reply);
    const row = await fastify.prisma.nativeSession.findUnique({ where: { id: request.params.sessionId } }).catch(() => null);
    // Strict owner-only: attaching to the WS replaces the game's active peer on the
    // container, so even an admin must not take over another user's stream via ticket.
    if (!row || row.userId !== request.user.userId) {
      return reply.code(404).send({ code: 'SESSION_NOT_FOUND', message: 'Session not found.' });
    }
    if (!isSessionLive(row)) {
      return reply.code(409).send({ code: 'SESSION_NOT_ACTIVE', message: 'Session is no longer active.' });
    }
    const dbUser = await fastify.prisma.user.findUnique({
      where: { id: row.userId },
      select: { role: true, nativeStreamAllowed: true },
    }).catch(() => null);
    if (dbUser && dbUser.role !== 'admin' && dbUser.nativeStreamAllowed === false) {
      return reply.code(403).send({ code: 'NATIVE_STREAMING_DISABLED', message: 'Native streaming is disabled for your account.' });
    }
    const ticket = mintTicket(fastify, row.id, request.user.userId);
    return {
      ticket,
      subprotocol: 'vnm-native',
      path: `/api/v1/native/sessions/${row.id}/signal`,
      expiresInSeconds: 60,
    };
  });

  const signalPreHandler = async (request, reply) => {
    const ticket = parseTicketFromSubprotocol(request.headers['sec-websocket-protocol']);
    const entry = ticket ? redeemWsTicket(fastify, ticket, request.params.sessionId) : null;
    if (!entry) {
      return reply.code(401).send({ code: 'UNAUTHORIZED', message: 'Invalid or expired ticket.' });
    }
    let row = null;
    try {
      row = await fastify.prisma.nativeSession.findUnique({ where: { id: request.params.sessionId } });
    } catch {
      row = null;
    }
    if (!row || row.userId !== entry.userId || !isSessionLive(row)) {
      return reply.code(401).send({ code: 'UNAUTHORIZED', message: 'Session not authorized.' });
    }
    const dbUser = await fastify.prisma.user.findUnique({
      where: { id: entry.userId },
      select: { role: true, nativeStreamAllowed: true },
    }).catch(() => null);
    if (dbUser && dbUser.role !== 'admin' && dbUser.nativeStreamAllowed === false) {
      return reply.code(403).send({ code: 'NATIVE_STREAMING_DISABLED', message: 'Native streaming is disabled for your account.' });
    }
    // Fastify preHandler runs before @fastify/websocket handleUpgrade, so rejected
    // requests receive HTTP 401 and never complete a WebSocket handshake.
    request.nativeValidatedRow = row;
  };

  fastify.get('/native/sessions/:sessionId/signal', {
    websocket: true,
    preHandler: signalPreHandler,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (socket, request) => {
    const row = request.nativeValidatedRow;
    if (!row) { try { socket.close(4401); } catch {} return; }

    const upstreamUrl = nativeWebSocketUpstreamUrl(fastify.nativeConfig?.url, row.id);
    let up;
    try {
      up = new WebSocket(upstreamUrl, {
        headers: { 'X-VNM-Native-Token': fastify.nativeConfig?.internalToken ?? process.env.NATIVE_INTERNAL_TOKEN ?? '' },
        maxPayload: 4 * 1024 * 1024,
        handshakeTimeout: 15000,
      });
    } catch {
      try { socket.close(1011, 'Upstream connection failed'); } catch {}
      return;
    }

    let upOpen = false;
    const queued = [];
    const flushQueue = () => {
      while (queued.length && upOpen && up.readyState === WebSocket.OPEN) {
        const m = queued.shift();
        up.send(m.data, { binary: m.isBinary });
      }
    };
    // Bound both message count and aggregate bytes queued while upstream connects so
    // a client cannot buffer up to maxPayload * queueLimit of memory per socket.
    const MAX_QUEUED_BYTES = 2 * 1024 * 1024;
    let queuedBytes = 0;
    let closed = false;
    let forceCloseTimer = null;
    // Hard TCP reset on an in-flight handshake: ws.terminate() alone calls req.abort(),
    // which can leave the underlying socket half-open indefinitely against a non-reading
    // peer. Grabbing and resetting the raw socket BEFORE terminate() releases both FDs at once.
    const abortUpstreamHard = () => {
      const sock = up._socket || up._req?.socket;
      try {
        if (sock && typeof sock.resetAndDestroy === 'function') sock.resetAndDestroy();
        else if (sock) sock.destroy();
      } catch {}
      try { up.terminate(); } catch {}
    };
    const clearTimers = () => { clearTimeout(connectGuard); if (forceCloseTimer) clearTimeout(forceCloseTimer); };
    const closeBoth = (code = 1000, reason = '') => {
      if (closed) return;
      closed = true;
      clearTimers();
      queued.length = 0;
      queuedBytes = 0;
      try {
        if (up.readyState === WebSocket.CONNECTING) abortUpstreamHard();
        else if (up.readyState === WebSocket.OPEN) {
          up.close(safeCloseCode(code, 1000), String(reason || 'closed').slice(0, 120));
          // Never let graceful close linger past 3s if peer never echoes the close frame.
          forceCloseTimer = setTimeout(() => { try { up.terminate(); } catch {} }, 3000);
          forceCloseTimer.unref?.();
        }
      } catch {}
      try {
        if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
        else if (socket.readyState === WebSocket.OPEN) socket.close(safeCloseCode(code, 1000), String(reason || 'closed').slice(0, 120));
      } catch {}
    };
    const connectGuard = setTimeout(() => {
      if (!upOpen) closeBoth(1011, 'Upstream connect timeout');
    }, 20_000);
    connectGuard.unref?.();

    socket.on('message', (data, isBinary) => {
      if (closed) return;
      const payload = isBinary ? data : data.toString('utf8');
      const byteLen = isBinary ? payload.byteLength : Buffer.byteLength(payload, 'utf8');
      if (upOpen && up.readyState === WebSocket.OPEN) {
        try { up.send(payload, { binary: isBinary }); } catch { closeBoth(1011, 'upstream send failed'); }
      } else if (!upOpen && !closed && queued.length < 32 && queuedBytes + byteLen <= MAX_QUEUED_BYTES) {
        queued.push({ data: payload, isBinary });
        queuedBytes += byteLen;
      } else if (!upOpen) {
        closeBoth(1009, 'Pre-connect message queue exceeded');
      }
    });
    up.on('open', () => {
      clearTimeout(connectGuard);
      if (closed) { abortUpstreamHard(); return; }
      upOpen = true;
      try { flushQueue(); } catch { closeBoth(1011, 'upstream flush failed'); }
      queuedBytes = 0;
    });
    up.on('message', (data, isBinary) => {
      if (closed) return;
      const payload = isBinary ? data : data.toString('utf8');
      if (socket.readyState === WebSocket.OPEN) {
        try { socket.send(payload, { binary: isBinary }); } catch { closeBoth(1011, 'client send failed'); }
      }
    });
    socket.on('close', (code, reason) => {
      closeBoth(code || 1000, String(reason || ''));
    });
    socket.on('error', () => closeBoth(1011, 'client error'));
    up.on('close', (code, reason) => {
      clearTimers();
      closed = true;
      try { if (socket.readyState === WebSocket.OPEN) socket.close(safeCloseCode(code, 1011), String(reason || '').slice(0, 120)); } catch {}
    });
    up.on('error', () => closeBoth(1011, 'upstream error'));
    up.on('unexpected-response', (_req, res) => {
      const code = res?.statusCode === 401 ? 4401 : (res?.statusCode === 404 ? 4404 : 1011);
      try { if (socket.readyState === WebSocket.OPEN) socket.close(code, 'Upstream rejected'); } catch {}
      closeBoth(1011, 'upstream unexpected response');
    });
  });

  fastify.get('/native/admin/sessions', async (request, reply) => {
    if (request.user?.role !== 'admin') {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Administrator access required.' });
    }
    if (!isEnabled()) return disabledReply(reply);
    const rows = await fastify.prisma.nativeSession.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
    const users = await fastify.prisma.user.findMany({ select: { id: true, username: true } });
    const names = new Map(users.map(u => [u.id, u.username]));
    let liveItems = null;
    try { liveItems = (await getClient(fastify).listSessions()).items || []; } catch { liveItems = null; }
    const liveById = new Map((liveItems || []).map(s => [s.id, s]));
    const merged = liveItems ? await reconcileRows(rows, liveItems) : rows;
    return { items: merged.map(r => ({ ...publicSession(r, liveById.get(r.id)), username: names.get(r.userId) || 'unknown' })) };
  });

  fastify.post('/native/admin/sessions/:sessionId/stop', async (request, reply) => {
    if (request.user?.role !== 'admin') {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Administrator access required.' });
    }
    if (!isEnabled()) return disabledReply(reply);
    const row = await fastify.prisma.nativeSession.findUnique({ where: { id: request.params.sessionId } });
    if (!row) return reply.code(404).send({ code: 'SESSION_NOT_FOUND', message: 'Session not found.' });
    try { await getClient(fastify).stopSession(row.id, 'admin'); } catch (err) {
      if (err.statusCode !== 404) return reply.code(err.statusCode || 502).send({ message: err.message });
    }
    await fastify.prisma.nativeSession.update({ where: { id: row.id }, data: { status: 'stopped', stopReason: 'admin', stoppedAt: new Date(), patchStageToken: null } }).catch(() => {});
    await removeNativePatchStage(row.patchStageToken).catch(() => {});
    return { status: 'stopped' };
  });

  fastify.get('/native/admin/supervisor', async (request, reply) => {
    if (request.user?.role !== 'admin') {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Administrator access required.' });
    }
    if (!isEnabled()) return { enabled: false };
    try {
      const info = await getClient(fastify).health();
      return { ...info, enabled: true, supervisor: info?.status === 'ok' ? 'ok' : 'degraded' };
    } catch {
      return { enabled: true, supervisor: 'unreachable' };
    }
  });

  fastify.post('/native/admin/runtime/rebuild', async (request, reply) => {
    if (request.user?.role !== 'admin') {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Administrator access required.' });
    }
    if (!isEnabled()) return disabledReply(reply);
    try {
      const r = await getClient(fastify).runtimeRebuild();
      return { ok: true, result: r?.result || 'rebuilt' };
    } catch (err) {
      return reply.code(err.statusCode || 502).send({ code: err.code || 'RUNTIME_REBUILD_FAILED', message: err.message || 'Runtime rebuild failed.' });
    }
  });

  // ── Admin-only Bench store proxy (explicit allowlist; internal token never leaves server) ──
  const SAFE_BENCH_ID = /^[A-Za-z0-9_-]{1,64}$/;

  const benchProxy = async (method, upstreamPath, request, reply) => {
    if (!isEnabled()) return disabledReply(reply);
    if (request.user?.role !== 'admin') {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Administrator access required.' });
    }
    const base = (fastify.nativeConfig?.url || process.env.VNM_NATIVE_URL || 'http://vnm-native:8080').replace(/\/+$/, '');
    const token = fastify.nativeConfig?.internalToken ?? process.env.NATIVE_INTERNAL_TOKEN ?? '';
    const fetchImpl = fastify.nativeBenchFetch || globalThis.fetch;
    const hasBody = method === 'POST' || method === 'PUT';
    const headers = { 'X-VNM-Native-Token': token, Accept: 'application/json' };
    if (hasBody) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetchImpl(`${base}${upstreamPath}`, {
        method,
        headers,
        body: hasBody ? JSON.stringify(request?.body ?? {}) : undefined,
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      return reply.code(503).send({ code: 'NATIVE_UNAVAILABLE', message: 'Native supervisor is unreachable.' });
    }
    const cd = res.headers?.get?.('content-disposition');
    if (cd) reply.header('Content-Disposition', cd);
    const ct = res.headers?.get?.('content-type') || '';
    if (ct.includes('application/json')) {
      const data = await res.json().catch(() => ({}));
      if (!res.ok && data && typeof data.detail === 'string' && !data.message) data.message = data.detail;
      return reply.code(res.status).send(data);
    }
    const text = await res.text().catch(() => '');
    return reply.code(res.status).type(ct || 'text/plain; charset=utf-8').send(text);
  };

  const benchBodyOpts = { bodyLimit: 16 * 1024 * 1024 };

  fastify.get('/native/admin/bench/runs', async (request, reply) => {
    const q = new URLSearchParams();
    if (request.query?.limit !== undefined) {
      const lim = Number.parseInt(request.query.limit, 10);
      if (!Number.isFinite(lim) || lim < 1 || lim > 2000) return reply.code(400).send({ message: 'Invalid limit.' });
      q.set('limit', String(lim));
    }
    if (typeof request.query?.gameId === 'string' && SAFE_BENCH_ID.test(request.query.gameId)) q.set('gameId', request.query.gameId);
    if (request.query?.pinned === 'true' || request.query?.pinned === 'false') q.set('pinned', request.query.pinned);
    const qs = q.toString();
    return benchProxy('GET', `/internal/bench/runs${qs ? '?' + qs : ''}`, request, reply);
  });

  fastify.post('/native/admin/bench/runs', benchBodyOpts, async (request, reply) =>
    benchProxy('POST', '/internal/bench/runs', request, reply));
  fastify.post('/native/admin/bench/runs/import', benchBodyOpts, async (request, reply) =>
    benchProxy('POST', '/internal/bench/runs/import', request, reply));
  fastify.get('/native/admin/bench/export/all', async (request, reply) =>
    benchProxy('GET', '/internal/bench/export/all', request, reply));
  fastify.get('/native/admin/bench/export.csv', async (request, reply) => {
    const ids = typeof request.query?.ids === 'string' ? request.query.ids : null;
    const safeIds = ids && ids.split(',').every(s => SAFE_BENCH_ID.test(s.trim())) ? `?ids=${encodeURIComponent(ids)}` : '';
    return benchProxy('GET', `/internal/bench/export.csv${safeIds}`, request, reply);
  });

  fastify.get('/native/admin/bench/runs/:runId', async (request, reply) => {
    if (!SAFE_BENCH_ID.test(request.params.runId || '')) return reply.code(400).send({ message: 'Invalid runId.' });
    return benchProxy('GET', `/internal/bench/runs/${request.params.runId}`, request, reply);
  });
  fastify.put('/native/admin/bench/runs/:runId', benchBodyOpts, async (request, reply) => {
    if (!SAFE_BENCH_ID.test(request.params.runId || '')) return reply.code(400).send({ message: 'Invalid runId.' });
    return benchProxy('PUT', `/internal/bench/runs/${request.params.runId}`, request, reply);
  });
  fastify.delete('/native/admin/bench/runs/:runId', async (request, reply) => {
    if (!SAFE_BENCH_ID.test(request.params.runId || '')) return reply.code(400).send({ message: 'Invalid runId.' });
    return benchProxy('DELETE', `/internal/bench/runs/${request.params.runId}`, request, reply);
  });
  fastify.put('/native/admin/bench/runs/:runId/cases/:caseId', benchBodyOpts, async (request, reply) => {
    if (!SAFE_BENCH_ID.test(request.params.runId || '') || !SAFE_BENCH_ID.test(request.params.caseId || '')) {
      return reply.code(400).send({ message: 'Invalid runId or caseId.' });
    }
    return benchProxy('PUT', `/internal/bench/runs/${request.params.runId}/cases/${request.params.caseId}`, request, reply);
  });
  fastify.get('/native/admin/bench/runs/:runId/export', async (request, reply) => {
    if (!SAFE_BENCH_ID.test(request.params.runId || '')) return reply.code(400).send({ message: 'Invalid runId.' });
    return benchProxy('GET', `/internal/bench/runs/${request.params.runId}/export`, request, reply);
  });
  fastify.get('/native/admin/bench/runs/:runId/export.csv', async (request, reply) => {
    if (!SAFE_BENCH_ID.test(request.params.runId || '')) return reply.code(400).send({ message: 'Invalid runId.' });
    return benchProxy('GET', `/internal/bench/runs/${request.params.runId}/export.csv`, request, reply);
  });
}
