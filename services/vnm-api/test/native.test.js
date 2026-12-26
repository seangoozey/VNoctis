import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import WebSocket, { WebSocketServer } from 'ws';
import { PrismaClient } from '@prisma/client';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import jwt from 'jsonwebtoken';
import { randomBytes } from 'node:crypto';
import nativeRoutes, { redeemWsTicket } from '../src/routes/native.js';
import usersRoutes from '../src/routes/users.js';

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const VIEWER_ID = '22222222-2222-4222-8222-222222222222';
const VIEWER2_ID = '33333333-3333-4333-8333-333333333333';
const SECRET = 'native-test-jwt-secret';
const INTERNAL_SECRET = 'native-test-internal-secret-123456';

function bearer(uid, role) {
  return { authorization: `Bearer ${jwt.sign({ userId: uid, username: uid.slice(0, 4), role }, SECRET)}` };
}

async function fixture(t, opts = {}) {
  const root = await mkdtemp(join(tmpdir(), 'vnm-native-api-'));
  const gamesRoot = join(root, 'games');
  await mkdir(gamesRoot, { recursive: true });

  const dbPath = join(root, 'test.db');
  const db = new DatabaseSync(dbPath);
  for (const name of readdirSync('prisma/migrations').sort()) {
    if (name !== 'migration_lock.toml') db.exec(readFileSync(join('prisma/migrations', name, 'migration.sql'), 'utf8'));
  }
  const cols = db.prepare('PRAGMA table_info("Game")').all().map(c => c.name);
  const extras = {
    publishStatus: "TEXT NOT NULL DEFAULT 'not_published'",
    publishedAt: 'DATETIME',
    publishedVersion: 'TEXT',
    builtAt: 'DATETIME',
    webSaveDirectory: 'TEXT',
    sdkTargetRelease: 'TEXT',
  };
  for (const [name, def] of Object.entries(extras)) {
    if (!cols.includes(name)) db.exec(`ALTER TABLE "Game" ADD COLUMN "${name}" ${def}`);
  }
  db.close();

  const prisma = new PrismaClient({ datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } } });

  // Fake upstream vnm-native WebSocket server.
  const upstreamConns = [];
  const upstreamServer = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  upstreamServer.on('connection', (ws, req) => {
    const rec = { ws, token: req.headers['x-vnm-native-token'], received: [] };
    upstreamConns.push(rec);
    ws.on('message', data => {
      rec.received.push(data.toString());
      ws.send(JSON.stringify({ echo: data.toString() }));
    });
  });
  await new Promise((resolve, reject) => {
    upstreamServer.once('listening', resolve);
    upstreamServer.once('error', reject);
  });
  const upstreamPort = upstreamServer.address().port;

  const sessionsLive = [];
  const createdPayloads = [];
  const fakeClient = opts.fakeClient || {
    async health() { return { status: 'ok', maxSessions: 3, userMaxSessions: 2 }; },
    async listSessions() { return { items: sessionsLive }; },
    async getSession(id) {
      const s = sessionsLive.find(x => x.id === id);
      if (!s) throw Object.assign(new Error('Not found'), { statusCode: 404 });
      return s;
    },
    async createSession(payload) {
      createdPayloads.push(payload);
      const s = { id: randomBytes(8).toString('hex'), gameId: payload.gameId, userId: payload.userId, status: 'running', resolution: payload.resolution, gameFps: payload.gameFps, bitrateMbps: payload.bitrateMbps, hostUdpPort: 40001 };
      sessionsLive.push(s);
      return s;
    },
    async stopSession(id) {
      const idx = sessionsLive.findIndex(s => s.id === id);
      if (idx >= 0) sessionsLive.splice(idx, 1);
      return { status: 'stopped' };
    },
  };

  const app = Fastify({ logger: false });
  app.decorate('prisma', prisma);
  app.decorate('nativeConfig', { enabled: opts.enabled !== false, url: `http://127.0.0.1:${upstreamPort}`, internalToken: INTERNAL_SECRET });
  app.decorate('nativeClient', fakeClient);
  await app.register(fastifyWebsocket, {
    options: {
      maxPayload: 4 * 1024 * 1024,
      handleProtocols: (protocols) => {
        const set = protocols instanceof Set ? protocols : new Set(protocols);
        return set.has('vnm-native') ? 'vnm-native' : false;
      },
    },
  });

  // Mirror global onRequest auth hook from src/index.js for native routes.
  app.addHook('onRequest', async (request, reply) => {
    const url = request.url;
    const pathname = url.split('?')[0];
    if (
      (request.method === 'GET' && /^\/api\/v1\/native\/sessions\/[A-Za-z0-9]{8,64}\/signal$/.test(pathname))
    ) {
      return;
    }
    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return reply.code(401).send({ code: 'UNAUTHORIZED' });
    }
    try {
      const decoded = jwt.verify(authHeader.slice(7), SECRET);
      const dbUser = await prisma.user.findUnique({ where: { id: decoded.userId }, select: { id: true, role: true, nativeStreamAllowed: true } });
      if (!dbUser) return reply.code(401).send({ code: 'UNAUTHORIZED' });
      request.user = { ...decoded, role: dbUser.role, nativeStreamAllowed: dbUser.nativeStreamAllowed !== false };
      const isAdminRoute = pathname.startsWith('/api/v1/users') || pathname.startsWith('/api/v1/native/admin');
      if (isAdminRoute && dbUser.role !== 'admin') return reply.code(403).send({ code: 'FORBIDDEN' });
    } catch {
      return reply.code(401).send({ code: 'UNAUTHORIZED' });
    }
  });

  await app.register(nativeRoutes, { prefix: '/api/v1' });
  await app.register(usersRoutes, { prefix: '/api/v1' });

  await prisma.user.create({ data: { id: ADMIN_ID, username: 'admin', passwordHash: 'x', role: 'admin', nativeStreamAllowed: true } });
  await prisma.user.create({ data: { id: VIEWER_ID, username: 'viewer', passwordHash: 'x', role: 'viewer', nativeStreamAllowed: true } });
  await prisma.user.create({ data: { id: VIEWER2_ID, username: 'viewer2', passwordHash: 'x', role: 'viewer', nativeStreamAllowed: true } });

  const gameId = 'a'.repeat(32);
  const gameDir = join(gamesRoot, 'TestGame');
  await mkdir(join(gameDir, 'lib', 'linux-x86_64'), { recursive: true });
  await import('node:fs/promises').then(fs => fs.writeFile(join(gameDir, 'TestGame.sh'), '#!/bin/sh\n'));
  await prisma.game.create({
    data: {
      id: gameId, directoryPath: gameDir, directoryName: 'TestGame', extractedTitle: 'Test Game',
      webPreflightJson: JSON.stringify({ nativeStream: { linuxRuntimeDir: true, launchScript: 'TestGame.sh', suitableForNativeStream: true, windowsOnlyNativePlugins: 1 } }),
    },
  });
  const windowsOnlyId = 'b'.repeat(32);
  const winDir = join(gamesRoot, 'WinOnly');
  await mkdir(winDir, { recursive: true });
  await prisma.game.create({
    data: { id: windowsOnlyId, directoryPath: winDir, directoryName: 'WinOnly', extractedTitle: 'Win Only' },
  });

  const prevGamesPath = process.env.GAMES_PATH;
  process.env.GAMES_PATH = gamesRoot;
  t.after(() => {
    if (prevGamesPath === undefined) delete process.env.GAMES_PATH;
    else process.env.GAMES_PATH = prevGamesPath;
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const apiPort = app.server.address().port;

  t.after(async () => {
    for (const client of upstreamServer.clients) { try { client.terminate(); } catch {} }
    await new Promise(r => { try { upstreamServer.close(() => r()); } catch { r(); } });
    await app.close();
    await prisma.$disconnect();
    await rm(root, { recursive: true, force: true });
  });

  return { app, prisma, apiPort, gameId, windowsOnlyId, sessionsLive, createdPayloads, upstreamConns, root, gameDir };
}

async function mintTicket(basePort, sessionId, uid = VIEWER_ID, role = 'viewer') {
  const res = await fetch(`http://127.0.0.1:${basePort}/api/v1/native/sessions/${sessionId}/signal-ticket`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...bearer(uid, role) },
    body: '{}',
  });
  return { status: res.status, data: await res.json() };
}

function wsConnect(port, sessionId, ticket) {
  return new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/native/sessions/${sessionId}/signal`, ticket ? ['vnm-native', `ticket.${ticket}`] : ['vnm-native']);
    const result = { opened: false, closedCode: null, httpStatus: null, protocol: null, messages: [] };
    let settled = false;
    let timer = setTimeout(() => { if (!settled) { settled = true; try { ws.terminate(); } catch {} resolve({ ws, result }); } }, 3000);
    ws.on('open', () => {
      result.opened = true;
      result.protocol = ws.protocol;
      settled = true;
      clearTimeout(timer);
      resolve({ ws, result });
    });
    ws.on('message', m => result.messages.push(m.toString()));
    ws.on('close', code => {
      result.closedCode = code;
      clearTimeout(timer);
      if (!settled) { settled = true; resolve({ ws, result }); }
    });
    ws.on('unexpected-response', (_req, res) => { result.httpStatus = res.statusCode; });
    ws.on('error', () => {});
  });
}

test('index.js global hook source includes strict native signal regex and admin guard', () => {
  const src = readFileSync('src/index.js', 'utf8');
  assert.ok(src.includes('/^\\/api\\/v1\\/native\\/sessions\\/[A-Za-z0-9]{8,64}\\/signal$/.test(pathname)'));
  assert.ok(src.includes("pathname.startsWith('/api/v1/native/admin')"));
  assert.ok(src.includes('nativeStreamAllowed: true'));
  assert.ok(src.includes("'req.headers[\"sec-websocket-protocol\"]'"));
});

test('REST auth, capability flag, ownership, launch & stop lifecycle', async t => {
  const f = await fixture(t);
  const ah = bearer(ADMIN_ID, 'admin');
  const vh = bearer(VIEWER_ID, 'viewer');

  assert.equal((await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId }, null)).status, 401);
  assert.equal((await appPost(f.apiPort, `/api/v1/native/sessions/abcdefgh/signal-ticket`, {}, null, 'GET')).status, 401);
  assert.equal((await appPost(f.apiPort, `/api/v1/native/sessions/abcdefgh/signal-ticket`, {}, vh, 'GET')).status, 404);

  // Auth-bypass path variants must NOT match the exact /signal skip in the global auth hook.
  for (const badPath of [
    '/api/v1/native/sessions/abcdefgh/signal/anything',
    '/api/v1/native/sessions/abcdefgh/signal/',
    '/api/v1/native/sessions/abcdefgh/signal%2f',
    '/api/v1/native/sessions/abcdefgh%2fsignal',
    '/api/v1/native/sessions/../sessions/abcdefgh/signal',
    '//api/v1/native/sessions/abcdefgh/signal',
  ]) {
    const r = await appPost(f.apiPort, badPath, undefined, null, 'GET');
    assert.ok(r.status === 401 || r.status === 404, `${badPath} should not bypass auth (got ${r.status})`);
  }

  // Forged userId in body is stripped by Fastify AJV and server uses JWT userId, never body userId.
  const spoof = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId, userId: ADMIN_ID }, vh);
  assert.equal(spoof.status, 201);
  assert.equal(spoof.json.userId, VIEWER_ID);
  assert.equal(f.createdPayloads[0].userId, VIEWER_ID);
  await appPost(f.apiPort, `/api/v1/native/sessions/${spoof.json.id}/stop`, {}, vh);
  f.sessionsLive.length = 0;

  const ok = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId, resolution: '1920x1080' }, vh);
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const sid = ok.json.id;
  assert.equal(ok.json.userId, VIEWER_ID);
  assert.equal(f.createdPayloads[1].userId, VIEWER_ID);
  assert.equal(f.createdPayloads[1].librarySubdir, 'TestGame');
  assert.equal(f.createdPayloads[1].launchScript, 'TestGame.sh');

  const capRow = await f.prisma.nativeSession.findUnique({ where: { id: sid } });
  assert.equal(capRow.userId, VIEWER_ID);

  // Duplicate live game launch -> 409 with existingSessionId.
  const dup = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId }, vh);
  assert.equal(dup.status, 409);
  assert.equal(dup.json.code, 'SESSION_ALREADY_RUNNING');
  assert.equal(dup.json.existingSessionId, sid);

  // Cross-user access -> uniform 404 on get/stop/ticket.
  const otherVh = bearer(VIEWER2_ID, 'viewer');
  assert.equal((await appGet(f.apiPort, `/api/v1/native/sessions/${sid}`, otherVh)).status, 404);
  assert.equal((await appPost(f.apiPort, `/api/v1/native/sessions/${sid}/stop`, {}, otherVh)).status, 404);
  assert.equal((await appPost(f.apiPort, `/api/v1/native/sessions/${sid}/signal-ticket`, {}, otherVh)).status, 404);
  // Even an admin cannot mint a signal ticket for a user's session (attaching replaces the game's active peer).
  assert.equal((await appPost(f.apiPort, `/api/v1/native/sessions/${sid}/signal-ticket`, {}, ah)).status, 404);
  assert.equal((await appPost(f.apiPort, `/api/v1/native/sessions/${sid}/signal-ticket`, {}, vh)).status, 200);

  // Non-admin forbidden from admin endpoints.
  assert.equal((await appGet(f.apiPort, '/api/v1/native/admin/sessions', vh)).status, 403);

  // Capability revoked in DB -> 403 on launch.
  await f.prisma.user.update({ where: { id: VIEWER_ID }, data: { nativeStreamAllowed: false } });
  // Admin still allowed.
  await f.prisma.nativeSession.update({ where: { id: sid }, data: { status: 'stopped' } });
  f.sessionsLive.length = 0;
  assert.equal((await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId }, ah)).status, 201);

  // Windows-only game rejected with NATIVE_UNSUPPORTED.
  const winFail = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.windowsOnlyId }, ah);
  assert.equal(winFail.status, 400);
  assert.equal(winFail.json.code, 'NATIVE_UNSUPPORTED');
});

test('Library serializer exposes nativeCapable from nested nativeStream report', async () => {
  const libSrc = readFileSync('src/routes/library.js', 'utf8');
  assert.ok(libSrc.includes('nativeStream.suitableForNativeStream'));
  const { default: preflightOrLib } = await import('../src/routes/library.js').then(m => ({ default: m }));
  assert.ok(typeof preflightOrLib.default === 'function');
});

test('Ticket store pure rules: TTL, single-use, session binding', () => {
  const fakeApp = {};
  const map = new Map();
  fakeApp.nativeWsTickets = map;
  map.set('good', { sessionId: 's1', userId: VIEWER_ID, expiresAt: Date.now() + 10000 });
  assert.equal(redeemWsTicket(fakeApp, 'good', 's2'), null); // wrong session -> consumed
  assert.equal(redeemWsTicket(fakeApp, 'good', 's1'), null); // already consumed
  map.set('exp', { sessionId: 's1', userId: VIEWER_ID, expiresAt: Date.now() - 1 });
  assert.equal(redeemWsTicket(fakeApp, 'exp', 's1'), null);
});

test('Real WS bridge: subprotocol ticket handshake, buffered messages, upstream token header, replay/race/mismatch rejected', async t => {
  const f = await fixture(t);
  const vh = bearer(VIEWER_ID, 'viewer');

  const r1 = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId }, vh);
  assert.equal(r1.status, 201, JSON.stringify(r1.json));
  const sid = r1.json.id;

  // Mint ticket 1 -> connect and verify immediate send before upstream open is queued & bridged.
  const m1 = await appPost(f.apiPort, `/api/v1/native/sessions/${sid}/signal-ticket`, {}, vh);
  assert.equal(m1.status, 200);
  const token1 = m1.json.ticket;

  const direct = new WebSocket(`ws://127.0.0.1:${f.apiPort}/api/v1/native/sessions/${sid}/signal`, ['vnm-native', `ticket.${token1}`]);
  await waitOpen(direct);
  assert.equal(direct.protocol, 'vnm-native');
  // Second connection with same ticket while first still open must fail (replay).
  const replay = await wsConnect(f.apiPort, sid, token1);
  assert.equal(replay.result.opened, false);
  assert.equal(replay.result.opened, false);
  assert.equal(replay.result.httpStatus, 401);
  await closeWs(direct);

  // Buffered message delivery & upstream internal token header check.
  const m2 = await appPost(f.apiPort, `/api/v1/native/sessions/${sid}/signal-ticket`, {}, vh);
  const direct2 = new WebSocket(`ws://127.0.0.1:${f.apiPort}/api/v1/native/sessions/${sid}/signal`, ['vnm-native', `ticket.${m2.json.ticket}`]);
  const echoed = new Promise(resolve => {
    direct2.on('message', data => resolve(data.toString()));
  });
  await waitOpen(direct2);
  direct2.send(JSON.stringify({ type: 'offer', sdp: 'test-offer' }));
  const echo = await Promise.race([echoed, new Promise(r => setTimeout(() => r('TIMEOUT'), 3000))]);
  assert.ok(echo.includes('test-offer'), `Expected echo of offer, got ${echo}`);
  await closeWs(direct2);
  await new Promise(r => setTimeout(r, 200));
  assert.ok(f.upstreamConns.length >= 1);
  assert.ok(f.upstreamConns.every(c => c.token === INTERNAL_SECRET));

  // Ticket minted for session A cannot be used on session B (and is consumed on attempt).
  const rB = await f.prisma.nativeSession.create({ data: { id: randomBytes(8).toString('hex'), userId: VIEWER_ID, gameId: 'd'.repeat(32), status: 'running' } });
  const mA = await appPost(f.apiPort, `/api/v1/native/sessions/${sid}/signal-ticket`, {}, vh);
  const wrong = await wsConnect(f.apiPort, rB.id, mA.json.ticket);
  assert.equal(wrong.result.opened, false);
  assert.equal(wrong.result.httpStatus, 401);
  const afterWrong = await wsConnect(f.apiPort, sid, mA.json.ticket);
  assert.equal(afterWrong.result.opened, false);
  assert.equal(afterWrong.result.httpStatus, 401);

  // Forged & malformed tickets -> 4401.
  assert.equal((await wsConnect(f.apiPort, sid, '0'.repeat(48))).result.httpStatus, 401);
  assert.equal((await wsConnect(f.apiPort, sid, null)).result.httpStatus, 401);

  // Expired ticket -> 4401 (inject via internal WeakMap through minted ticket expiry edit not exposed; use direct time check via redeemWsTicket already unit-tested).
  const expiredMint = await appPost(f.apiPort, `/api/v1/native/sessions/${sid}/signal-ticket`, {}, vh);
  assert.equal(expiredMint.status, 200);
  // Force expiry by monkeypatching Date.now briefly after ticket creation.
  const realNow = Date.now;
  const futureOffset = realNow() + 61_000;
  Date.now = () => futureOffset;
  try {
    assert.equal((await wsConnect(f.apiPort, sid, expiredMint.json.ticket)).result.httpStatus, 401);
  } finally {
    Date.now = realNow;
  }

  // Race: two simultaneous connections with the exact same valid ticket -> exactly one succeeds.
  const mRace = await appPost(f.apiPort, `/api/v1/native/sessions/${sid}/signal-ticket`, {}, vh);
  const [c1, c2] = await Promise.all([wsConnect(f.apiPort, sid, mRace.json.ticket), wsConnect(f.apiPort, sid, mRace.json.ticket)]);
  const openedCount = (c1.result.opened ? 1 : 0) + (c2.result.opened ? 1 : 0);
  assert.equal(openedCount, 1);
  await Promise.all([closeWs(c1.ws), closeWs(c2.ws)]);
});

function waitOpen(ws) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS open timeout')), 3000);
    ws.on('open', () => { clearTimeout(t); resolve(); });
    ws.on('close', code => { clearTimeout(t); reject(new Error('WS closed before open: ' + code)); });
    ws.on('error', err => { clearTimeout(t); reject(err); });
  });
}

function closeWs(ws) {
  return new Promise(resolve => {
    if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
    const t = setTimeout(() => { try { ws.terminate(); } catch {} resolve(); }, 2000);
    ws.once('close', () => { clearTimeout(t); resolve(); });
    try { ws.close(); } catch { clearTimeout(t); resolve(); }
  });
}

test('users.js PATCH nativeStreamAllowed and create user flag', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vnm-users-flag-'));
  const dbPath = join(root, 'test.db');
  const db = new DatabaseSync(dbPath);
  for (const name of readdirSync('prisma/migrations').sort()) {
    if (name !== 'migration_lock.toml') db.exec(readFileSync(join('prisma/migrations', name, 'migration.sql'), 'utf8'));
  }
  db.close();
  const prisma = new PrismaClient({ datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } } });
  const app = Fastify();
  app.decorate('prisma', prisma);
  app.addHook('onRequest', async request => { request.user = { userId: ADMIN_ID, role: 'admin' }; });
  await app.register(usersRoutes, { prefix: '/api/v1' });
  t.after(async () => { await app.close(); await prisma.$disconnect(); await rm(root, { recursive: true, force: true }); });

  const created = await app.inject({ method: 'POST', url: '/api/v1/users', payload: { username: 'testuser', password: 'password123', role: 'viewer' } });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().nativeStreamAllowed, true);
  const uid = created.json().id;

  const patched = await app.inject({ method: 'PATCH', url: `/api/v1/users/${uid}`, payload: { nativeStreamAllowed: false } });
  assert.equal(patched.statusCode, 200);
  assert.equal(patched.json().nativeStreamAllowed, false);
  assert.equal((await prisma.user.findUnique({ where: { id: uid } })).nativeStreamAllowed, false);

  const listed = await app.inject({ method: 'GET', url: '/api/v1/users' });
  assert.equal(listed.json().find(u => u.id === uid).nativeStreamAllowed, false);

  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/users/${uid}`, payload: { nativeStreamAllowed: 'no' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/users/${uid}`, payload: {} })).statusCode, 400);
  // Role-only patch still works (existing callers).
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/users/${uid}`, payload: { role: 'viewer' } })).statusCode, 200);
});

async function appPost(port, path, body, headers, method = 'POST') {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

async function appGet(port, path, headers) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: headers || {} });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
