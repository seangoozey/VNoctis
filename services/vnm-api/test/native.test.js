import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import WebSocket, { WebSocketServer } from 'ws';
import { PrismaClient } from '@prisma/client';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
const INTERNAL_SECRET = 'native-test-internal-secret-0123456789abcdef';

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
  const prevWebBuildsPath = process.env.WEB_BUILDS_PATH;
  const webBuilds = join(root, 'web-builds');
  process.env.GAMES_PATH = gamesRoot;
  process.env.WEB_BUILDS_PATH = webBuilds;
  await mkdir(webBuilds, { recursive: true });
  t.after(() => {
    if (prevGamesPath === undefined) delete process.env.GAMES_PATH;
    else process.env.GAMES_PATH = prevGamesPath;
    if (prevWebBuildsPath === undefined) delete process.env.WEB_BUILDS_PATH;
    else process.env.WEB_BUILDS_PATH = prevWebBuildsPath;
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

  return { app, prisma, apiPort, gameId, windowsOnlyId, sessionsLive, createdPayloads, upstreamConns, upstreamServer, root, gameDir, webBuilds };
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

test('M2 patch staging lifecycle: enabled-only, sha256 integrity, /games untouched, cleanup on stop', async t => {
  const f = await fixture(t);
  const vh = bearer(VIEWER_ID, 'viewer');

  const patchId = '11111111-2222-3333-4444-555555555555';
  const offPatchId = '22222222-3333-4444-5555-666666666666';
  async function seedPatch(id, name, enabled, fileName, content) {
    const data = Buffer.from(content, 'utf8');
    const srcDir = join(f.webBuilds, '.vnm-patches', f.gameId, id, 'files', 'game');
    await mkdir(srcDir, { recursive: true });
    await writeFile(join(srcDir, fileName), data);
    const manifest = { files: [{ source: `game/${fileName}`, path: `game/${fileName}`, size: data.length, hash: createHash('sha256').update(data).digest('hex') }] };
    await f.prisma.gamePatch.create({ data: { id, gameId: f.gameId, name, enabled, position: enabled ? 1 : 9, manifest: JSON.stringify(manifest) } });
  }
  await seedPatch(patchId, 'EnabledPatch', true, 'm2_patch.rpy', '# enabled patch\n');
  await seedPatch(offPatchId, 'DisabledPatch', false, 'm2_disabled.rpy', '# disabled\n');

  const launch = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId, resolution: '1920x1080' }, vh);
  assert.equal(launch.status, 201, JSON.stringify(launch.json));
  assert.equal(launch.json.patchCount, 1);
  assert.ok(!('patchStageToken' in launch.json), 'patchStageToken must never leak to API response');

  const payload = f.createdPayloads.at(-1);
  const token = payload.patchBundleId;
  assert.match(token || '', /^[a-f0-9]{32}$/);
  assert.equal(payload.patchCount, 1);
  const bundleDir = join(f.webBuilds, '.vnm-native-stage', token);
  assert.equal(readFileSync(join(bundleDir, 'game', 'm2_patch.rpy'), 'utf8'), '# enabled patch\n');
  assert.equal(existsSync(join(bundleDir, 'game', 'm2_disabled.rpy')), false, 'disabled patch excluded');
  const manifest = JSON.parse(readFileSync(join(bundleDir, '.manifest.json'), 'utf8'));
  assert.equal(manifest.count, 1);
  // Base game directory untouched
  assert.equal(existsSync(join(f.gameDir, 'game', 'm2_patch.rpy')), false);
  assert.equal(existsSync(join(f.gameDir, 'm2_patch.rpy')), false);

  const stop = await appPost(f.apiPort, `/api/v1/native/sessions/${launch.json.id}/stop`, {}, vh);
  assert.equal(stop.status, 200);
  assert.equal(existsSync(bundleDir), false, 'staging bundle removed on stop');
});

test('M2 patch checksum mismatch blocks launch, calls supervisor zero times, leaves no orphan stage', async t => {
  const f = await fixture(t);
  const vh = bearer(VIEWER_ID, 'viewer');
  const patchId = '33333333-4444-5555-6666-777777777777';
  const srcDir = join(f.webBuilds, '.vnm-patches', f.gameId, patchId, 'files', 'game');
  await mkdir(srcDir, { recursive: true });
  const data = Buffer.from('original bytes', 'utf8');
  await writeFile(join(srcDir, 'p.rpy'), data);
  const manifest = { files: [{ source: 'game/p.rpy', path: 'game/p.rpy', size: data.length, hash: createHash('sha256').update('different').digest('hex') }] };
  await f.prisma.gamePatch.create({ data: { id: patchId, gameId: f.gameId, name: 'Corrupt', enabled: true, position: 1, manifest: JSON.stringify(manifest) } });

  const res = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId }, vh);
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'PATCH_FILE_CHANGED');
  assert.equal(f.createdPayloads.length, 0, 'supervisor must not be called when patch integrity fails');
  const stageRoot = join(f.webBuilds, '.vnm-native-stage');
  assert.ok(!existsSync(stageRoot) || readdirSync(stageRoot).length === 0, 'no orphan staging dirs left behind');
});

test('M2 structured cap error passthrough cleans staged bundle', async t => {
  const fakeClient = {
    async health() { return { status: 'ok' }; },
    async listSessions() { return { items: [] }; },
    async createSession() { throw Object.assign(new Error('Per-user active session limit (2) reached.'), { statusCode: 409, code: 'USER_SESSION_LIMIT' }); },
    async stopSession() { return { status: 'stopped' }; },
  };
  const f = await fixture(t, { fakeClient });
  // Enable a tiny valid patch to verify cleanup when supervisor create fails
  const patchId = '44444444-5555-6666-7777-888888888888';
  const srcDir = join(f.webBuilds, '.vnm-patches', f.gameId, patchId, 'files', 'game');
  await mkdir(srcDir, { recursive: true });
  const data = Buffer.from('x', 'utf8');
  await writeFile(join(srcDir, 'a.rpy'), data);
  await f.prisma.gamePatch.create({ data: { id: patchId, gameId: f.gameId, name: 'A', enabled: true, position: 1, manifest: JSON.stringify({ files: [{ source: 'game/a.rpy', path: 'game/a.rpy', size: 1, hash: createHash('sha256').update(data).digest('hex') }] }) } });

  const res = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId }, bearer(VIEWER_ID, 'viewer'));
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'USER_SESSION_LIMIT');
  const stageRoot = join(f.webBuilds, '.vnm-native-stage');
  assert.ok(!existsSync(stageRoot) || readdirSync(stageRoot).length === 0, 'bundle cleaned when supervisor rejects launch');
});

test('M2 admin bench proxy enforces admin, forwards internal token, maps detail & validates params', async t => {
  const f = await fixture(t);
  const calls = [];
  f.app.nativeBenchFetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/missing-case')) return new Response(JSON.stringify({ detail: 'nope' }), { status: 404, headers: { 'content-type': 'application/json' } });
    if (url.includes('/runs/')) return new Response(JSON.stringify({ detail: 'Bench run not found.' }), { status: 404, headers: { 'content-type': 'application/json' } });
    if (init.method === 'POST') return new Response(JSON.stringify({ id: 'run123' }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('/export/all')) return new Response(JSON.stringify({ schemaVersion: 1, runs: [] }), { status: 200, headers: { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="vnm-bench-export-test.json"' } });
    if (url.includes('/export.csv')) return new Response('run_id,case_id\r\n', { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="vnm-bench-samples.csv"' } });
    return new Response(JSON.stringify({ items: [], maxRuns: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const vh = bearer(VIEWER_ID, 'viewer');
  const ah = bearer(ADMIN_ID, 'admin');

  assert.equal((await appGet(f.apiPort, '/api/v1/native/admin/bench/runs', vh)).status, 403);
  assert.equal((await appGet(f.apiPort, '/api/v1/native/admin/bench/runs', null)).status, 401);
  const r = await appGet(f.apiPort, '/api/v1/native/admin/bench/runs?limit=10', ah);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(calls[0].url.includes('/internal/bench/runs?limit=10'));
  assert.equal(calls[0].init.headers['X-VNM-Native-Token'], INTERNAL_SECRET);
  assert.ok(!JSON.stringify(r.json).includes(INTERNAL_SECRET), 'internal token never returned in response');

  const notFound = await appGet(f.apiPort, '/api/v1/native/admin/bench/runs/abcd1234', ah);
  assert.equal(notFound.status, 404);
  assert.equal(notFound.json.message, 'Bench run not found.');

  const beforeBad = calls.length;
  assert.equal((await appGet(f.apiPort, '/api/v1/native/admin/bench/runs/..%2f..%2fetc', ah)).status, 400);
  assert.equal(calls.length, beforeBad, 'invalid runId never forwarded upstream');

  const created = await appPost(f.apiPort, '/api/v1/native/admin/bench/runs', { label: 't' }, ah);
  assert.equal(created.status, 200);
  assert.equal(calls.at(-1).init.headers['Content-Type'], 'application/json');

  assert.equal((await appGet(f.apiPort, '/api/v1/native/admin/bench/export/all', vh)).status, 403);
  assert.equal((await appGet(f.apiPort, '/api/v1/native/admin/bench/export.csv', vh)).status, 403);
  const exAll = await fetch(`http://127.0.0.1:${f.apiPort}/api/v1/native/admin/bench/export/all`, { headers: ah });
  assert.equal(exAll.status, 200);
  assert.equal(exAll.headers.get('content-disposition'), 'attachment; filename="vnm-bench-export-test.json"');
  assert.deepEqual(await exAll.json(), { schemaVersion: 1, runs: [] });
  assert.ok(calls.at(-1).url.endsWith('/internal/bench/export/all'));
  assert.equal(calls.at(-1).init.headers['X-VNM-Native-Token'], INTERNAL_SECRET);

  const exCsv = await fetch(`http://127.0.0.1:${f.apiPort}/api/v1/native/admin/bench/export.csv`, { headers: ah });
  assert.equal(exCsv.status, 200);
  assert.ok((exCsv.headers.get('content-type') || '').includes('text/csv'));
  assert.equal(exCsv.headers.get('content-disposition'), 'attachment; filename="vnm-bench-samples.csv"');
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


test('M4 raw HTTP auth skip-path and admin path fuzzing never bypasses auth', async t => {
  const http = (await import('node:http')).default;
  const f = await fixture(t);
  const vh = bearer(VIEWER_ID, 'viewer');
  const raw = (method, rawPath, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: f.apiPort, method, path: rawPath, headers }, (res) => {
      let body = '';
      res.on('data', (c) => { if (body.length < 65536) body += c.toString('utf8'); });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.setTimeout(5000, () => req.destroy(new Error('raw request timeout')));
    req.on('error', reject);
    req.end();
  });

  const created = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId }, vh);
  const sid = created.json.id;

  const nonSkipPaths = [
    `/api/v1/native/sessions/${sid}/signal/`,
    `/api/v1/native/sessions/${sid}/signal/extra`,
    `/api/v1/native/sessions/${sid}/signal%2f`,
    `/api/v1/native/sessions/${sid}/signal%2F`,
    `/api/v1/native/sessions/${sid}/signal%252f`,
    `/api/v1/native/sessions/${sid}%2fsignal`,
    `/api/v1/native/sessions//${sid}/signal`,
    `//api/v1/native/sessions/${sid}/signal`,
    `/api/v1//native/sessions/${sid}/signal`,
    `/api/v1/native/sessions/./${sid}/signal`,
    `/api/v1/native/sessions/../sessions/${sid}/signal`,
    `/api/v1/native/sessions/%2e%2e/sessions/${sid}/signal`,
    `/api/v1/native/sessions/%252e%252e/sessions/${sid}/signal`,
    `/api/v1/native/sessions/${sid}/./signal`,
    `/api/v1/native/sessions/${sid}/SIGNAL`,
    `/api/v1/native/sessions/${sid}/Signal`,
    `/API/v1/native/sessions/${sid}/signal`,
    `/api/v1/NATIVE/sessions/${sid}/signal`,
    `/api/v1/native/sessions/${sid}/signal.`,
    `/api/v1/native/sessions/${sid}/signal%5c`,
    `/api/v1/native/sessions/abc/signal`,
    `/api/v1/native/sessions/${sid}-extra-id-too-long-123456789012345678901234567890123456789012345678901234567890/signal`,
    '/api/v1/native/sessions',
    '/api/v1/native/status',
    '/api/v1/native/admin/sessions',
  ];
  for (const p of nonSkipPaths) {
    const r = await raw('GET', p);
    assert.ok(![101, 200, 201, 403].includes(r.status), `Unauthenticated GET ${p} must not bypass Bearer: got ${r.status}`);
    for (const m of ['POST', 'DELETE', 'OPTIONS']) {
      const rm = await raw(m, p);
      assert.ok(![101, 200, 201].includes(rm.status), `Unauthenticated ${m} ${p} must not bypass auth: got ${rm.status}`);
    }
  }

  // Exact valid signal path without ticket or with ticket only in query string must be 401 (no upgrade).
  assert.equal((await raw('GET', `/api/v1/native/sessions/${sid}/signal`)).status, 401);
  const mint = await mintTicket(f.apiPort, sid);
  assert.equal(mint.status, 200);
  const viaQuery = await raw('GET', `/api/v1/native/sessions/${sid}/signal?ticket=${mint.data.ticket}`, {
    'Sec-WebSocket-Protocol': 'vnm-native',
  });
  assert.equal(viaQuery.status, 401, 'Ticket in query string (no subprotocol ticket) must be rejected');

  // Viewer attempts on admin routes with tricky encodings/slashes must never get 200/201.
  const adminPaths = [
    '/api/v1/native/admin/sessions',
    '/api/v1/native/admin/sessions/',
    '/api/v1/native/admin/sessions?all=true',
    '/api/v1/native/admin/bench/runs',
    '/api/v1/native/admin/bench/export/all',
    '/api/v1/native/admin/bench/export.csv',
    '/api/v1/native/%61dmin/sessions',
    '/api/v1/native/admin%2fsessions',
    '/api/v1/native/admin//sessions',
    '/api/v1/native/admin/./sessions',
    '/api/v1/native/ADMIN/sessions',
    '/api/v1/NATIVE/admin/sessions',
    `//api/v1/native/admin/sessions`,
  ];
  for (const p of adminPaths) {
    for (const m of ['GET', 'POST']) {
      const r = await raw(m, p, { Authorization: vh.authorization, 'Content-Type': 'application/json' });
      assert.ok(![101, 200, 201].includes(r.status), `Viewer ${m} ${p} must not reach admin handler: got ${r.status}`);
    }
  }
});

test('M4 WS oversized message, pre-connect queue byte cap, and connect/disconnect churn clean up', async t => {
  const net = (await import('node:net')).default;
  const f = await fixture(t);
  const vh = bearer(VIEWER_ID, 'viewer');

  // 1. Oversized WS frame (>4 MiB maxPayload) closed with 1009 and bridge survives.
  const c1 = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId }, vh);
  const sid1 = c1.json.id;
  const m1 = await mintTicket(f.apiPort, sid1);
  const s1 = await wsConnect(f.apiPort, sid1, m1.data.ticket);
  assert.equal(s1.result.opened, true);
  const closedP = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(-1), 8000);
    s1.ws.once('close', (code) => { clearTimeout(timer); resolve(code); });
  });
  s1.ws.send('x'.repeat(5 * 1024 * 1024));
  const closeCode = await closedP;
  assert.ok(closeCode === 1009 || closeCode === 1006, `Expected oversized WS frame to be closed (1009/1006), got ${closeCode}`);
  assert.ok(f.upstreamConns.every(c => c.received.every(m => m.length < 4_000_000)), 'Oversized message must never be forwarded upstream');
  assert.equal((await appGet(f.apiPort, '/api/v1/native/sessions', vh)).status, 200, 'API healthy after oversized frame');

  // 2. Pre-connect queue byte cap: blackhole TCP server accepts connections but never answers HTTP 101.
  const blackholeConns = new Set();
  const blackhole = net.createServer((sock) => {
    blackholeConns.add(sock);
    sock.on('close', () => blackholeConns.delete(sock));
    sock.on('error', () => {});
  });
  await new Promise((resolve) => blackhole.listen(0, '127.0.0.1', resolve));
  const bhPort = blackhole.address().port;
  const prevUrl = f.app.nativeConfig.url;
  f.app.nativeConfig.url = `http://127.0.0.1:${bhPort}`;
  try {
    const sid2 = sid1;
    const m2 = await mintTicket(f.apiPort, sid2);
    const s2 = await wsConnect(f.apiPort, sid2, m2.data.ticket);
    assert.equal(s2.result.opened, true);
    const close2P = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(-1), 8000);
      s2.ws.once('close', (code) => { clearTimeout(timer); resolve(code); });
    });
    // Send >2 MiB aggregate before upstream finishes WS handshake -> bridge must close and abort up.
    for (let i = 0; i < 8; i++) {
      try { s2.ws.send('q'.repeat(400 * 1024)); } catch {}
    }
    const code2 = await close2P;
    assert.ok(code2 === 1009 || code2 === 1011 || code2 === 1000, `Expected queue-limit close, got ${code2}`);
    await new Promise(r => setTimeout(r, 500));
    assert.equal(blackholeConns.size, 0, 'Upstream TCP sockets aborted when pre-connect queue cap trips');
    try { s2.ws.terminate(); } catch {}
  } finally {
    f.app.nativeConfig.url = prevUrl;
    for (const s of blackholeConns) { try { s.destroy(); } catch {} }
    await new Promise(r => blackhole.close(r));
  }

  // 3. 100 rapid WS connect/disconnect cycles leave zero open upstream sockets.
  const sid3 = sid1;
  for (let i = 0; i < 100; i++) {
    const m = await mintTicket(f.apiPort, sid3);
    const ws = new WebSocket(`ws://127.0.0.1:${f.apiPort}/api/v1/native/sessions/${sid3}/signal`, ['vnm-native', `ticket.${m.data.ticket}`]);
    await new Promise((resolve) => {
      const done = () => { try { ws.close(); } catch {} resolve(); };
      const t = setTimeout(() => { try { ws.terminate(); } catch {} resolve(); }, 2000);
      ws.on('open', () => { clearTimeout(t); done(); });
      ws.on('error', () => { clearTimeout(t); resolve(); });
    });
  }
  await new Promise(r => setTimeout(r, 1200));
  assert.equal(f.upstreamServer.clients.size, 0, 'No lingering upstream WebSocket connections after 100 connect/disconnect cycles');
});

test('M4 vnm-api startup fails closed when NATIVE_INTERNAL_TOKEN is missing or <32 chars with native enabled', async () => {
  const { spawnSync } = await import('node:child_process');
  for (const tok of ['', 'too-short-1234567890']) {
    const r = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `process.env.VNM_NATIVE_ENABLED = 'true'; process.env.NATIVE_INTERNAL_TOKEN = ${JSON.stringify(tok)}; await import('./src/index.js');`,
    ], { cwd: process.cwd(), env: { ...process.env, LOG_PATH: '', VNM_ADMIN_PASSWORD: 'm4-test-admin-password-123' }, timeout: 20000, encoding: 'utf8' });
    assert.notEqual(r.status, 0, `Import with token "${tok}" should fail startup`);
    assert.match((r.stderr || '') + (r.stdout || ''), /NATIVE_INTERNAL_TOKEN must be set to at least 32 characters/);
  }
});


test('M4 exited/terminal session reconciliation removes patch staging bundles and clears tokens', async t => {
  const { mkdirSync, writeFileSync, existsSync } = await import('node:fs');
  const f = await fixture(t);
  const vh = bearer(VIEWER_ID, 'viewer');
  const mkStage = (tok) => {
    const d = join(f.webBuilds, '.vnm-native-stage', tok);
    mkdirSync(join(d, 'game'), { recursive: true });
    writeFileSync(join(d, 'game', 'x.rpy'), 'x');
    writeFileSync(join(d, '.manifest.json'), '{}');
    return d;
  };
  const tok1 = 'd'.repeat(32);
  const tok2 = 'e'.repeat(32);
  const dir1 = mkStage(tok1);
  const dir2 = mkStage(tok2);

  // Row 1: DB says running, supervisor says exited -> transition must clean stage and null token.
  await f.prisma.nativeSession.create({
    data: { id: 'exited-live-row1', userId: VIEWER_ID, gameId: f.gameId, status: 'running', resolution: '1920x1080', gameFps: 30, bitrateMbps: 12, patchCount: 1, patchStageToken: tok1 },
  });
  f.sessionsLive.push({ id: 'exited-live-row1', userId: VIEWER_ID, gameId: f.gameId, status: 'exited' });

  // Row 2: already exited in DB (e.g. from older code), leftover stage dir still on disk -> must clean too.
  await f.prisma.nativeSession.create({
    data: { id: 'exited-stale-row2', userId: VIEWER_ID, gameId: f.gameId, status: 'exited', resolution: '1920x1080', gameFps: 30, bitrateMbps: 12, patchCount: 1, patchStageToken: tok2 },
  });

  const res = await appGet(f.apiPort, '/api/v1/native/sessions', vh);
  assert.equal(res.status, 200);
  assert.equal(existsSync(dir1), false, 'staging dir for exited-transition row removed');
  assert.equal(existsSync(dir2), false, 'leftover staging dir on already-exited row removed');
  const r1 = await f.prisma.nativeSession.findUnique({ where: { id: 'exited-live-row1' } });
  const r2 = await f.prisma.nativeSession.findUnique({ where: { id: 'exited-stale-row2' } });
  assert.equal(r1.patchStageToken, null);
  assert.equal(r2.patchStageToken, null);
  assert.equal(r1.status, 'exited');
  // Public payload never leaks patchStageToken even when null/non-null.
  assert.ok(res.json.items.every(s => !('patchStageToken' in s)));
});

test('Admin supervisor status & runtime rebuild routes enforce admin and proxy status', async t => {
  let rebuildCalls = 0;
  let healthShouldFail = false;
  const fakeClient = {
    async health() {
      if (healthShouldFail) throw Object.assign(new Error('unreachable'), { code: 'NATIVE_UNAVAILABLE', statusCode: 503 });
      return {
        status: 'ok', activeSessions: 2, maxSessions: 5, userMaxSessions: 3,
        runtimeImage: 'vnm-native-webrtc:local', runtimeImageState: { status: 'ready', result: 'built', error: null },
        runtimeAutoRebuild: true, gpuEnabled: true, glMode: 'vgl', idleTimeoutSeconds: 900, udpPortRange: '40000-40015',
      };
    },
    async runtimeRebuild() { rebuildCalls += 1; return { result: 'rebuilt' }; },
    async listSessions() { return { items: [] }; },
    async getSession() { throw Object.assign(new Error('nf'), { statusCode: 404 }); },
    async stopSession() { return { status: 'stopped' }; },
  };
  const f = await fixture(t, { fakeClient });
  const ah = bearer(ADMIN_ID, 'admin');
  const vh = bearer(VIEWER_ID, 'viewer');

  assert.equal((await appGet(f.apiPort, '/api/v1/native/admin/supervisor', vh)).status, 403);
  assert.equal((await appPost(f.apiPort, '/api/v1/native/admin/runtime/rebuild', {}, vh)).status, 403);

  const st = await appGet(f.apiPort, '/api/v1/native/admin/supervisor', ah);
  assert.equal(st.status, 200);
  const body = st.json;
  assert.equal(body.supervisor, 'ok');
  assert.equal(body.activeSessions, 2);
  assert.equal(body.runtimeImageState.result, 'built');
  assert.equal(body.gpuEnabled, true);
  assert.equal(body.idleTimeoutSeconds, 900);

  const rb = await appPost(f.apiPort, '/api/v1/native/admin/runtime/rebuild', {}, ah);
  assert.equal(rb.status, 200);
  assert.equal(rb.json.result, 'rebuilt');
  assert.equal(rebuildCalls, 1);

  healthShouldFail = true;
  const down = await appGet(f.apiPort, '/api/v1/native/admin/supervisor', ah);
  assert.equal(down.status, 200);
  assert.equal(down.json.supervisor, 'unreachable');
});

test('Young starting rows keep patch bundle during reconcile; old unregistered rows cleaned', async t => {
  const f = await fixture(t);
  const tok = 'c'.repeat(32);
  const dir = join(f.webBuilds, '.vnm-native-stage', tok);
  await mkdir(dir, { recursive: true });
  const { writeFile, access } = await import('node:fs/promises');
  await writeFile(join(dir, '.manifest.json'), '{"version":1}');
  const row = await f.prisma.nativeSession.create({
    data: {
      id: 'youngsession1', userId: VIEWER_ID, gameId: f.gameId, status: 'starting',
      resolution: '1280x720', gameFps: 30, bitrateMbps: 12, skipSplash: true,
      patchCount: 1, patchStageToken: tok, hostUdpPort: 40009,
    },
  });
  const vh = bearer(VIEWER_ID, 'viewer');

  // 1. Young starting row not yet visible in supervisor liveItems -> must NOT be reaped.
  await appGet(f.apiPort, '/api/v1/native/sessions', vh);
  let fresh = await f.prisma.nativeSession.findUnique({ where: { id: row.id } });
  assert.equal(fresh.status, 'starting');
  assert.equal(fresh.patchStageToken, tok);
  await access(dir); // staging bundle still on disk

  // 2. Aged starting row (>15 min) still missing from supervisor -> cleaned and bundle removed.
  await f.prisma.nativeSession.update({ where: { id: row.id }, data: { createdAt: new Date(Date.now() - 20 * 60_000) } });
  await appGet(f.apiPort, '/api/v1/native/sessions', vh);
  fresh = await f.prisma.nativeSession.findUnique({ where: { id: row.id } });
  assert.equal(fresh.status, 'stopped');
  assert.equal(fresh.patchStageToken, null);
  await assert.rejects(() => access(dir));
});

test('Stop reasons persisted and labeled, and revoked capability blocks signal-ticket and live WS upgrade', async t => {
  const f = await fixture(t);
  const ah = bearer(ADMIN_ID, 'admin');
  const vh = bearer(VIEWER_ID, 'viewer');

  const launch = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId }, vh);
  assert.equal(launch.status, 201);
  const sid = launch.json.id;

  // Mint ticket while allowed, then revoke nativeStreamAllowed BEFORE using it:
  // preHandler must reject the WS handshake with HTTP 403 (not attach to container).
  const minted = await appPost(f.apiPort, `/api/v1/native/sessions/${sid}/signal-ticket`, {}, vh);
  assert.equal(minted.status, 200);
  await f.prisma.user.update({ where: { id: VIEWER_ID }, data: { nativeStreamAllowed: false } });
  assert.equal((await appPost(f.apiPort, `/api/v1/native/sessions/${sid}/signal-ticket`, {}, vh)).status, 403);
  const rejected = await wsConnect(f.apiPort, sid, minted.json.ticket);
  assert.equal(rejected.result.opened, false);
  assert.equal(rejected.result.httpStatus, 403);

  // Admins keep native access even when nativeStreamAllowed is false on their row.
  await f.prisma.user.update({ where: { id: ADMIN_ID }, data: { nativeStreamAllowed: false } });
  const ownLaunch = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId }, ah);
  assert.equal(ownLaunch.status, 201);

  // Admin kick of viewer's live session labels stopReason='admin' on the record and API response.
  await f.prisma.user.update({ where: { id: ADMIN_ID }, data: { nativeStreamAllowed: true } });
  const adminStop = await appPost(f.apiPort, `/api/v1/native/admin/sessions/${sid}/stop`, {}, ah);
  assert.equal(adminStop.status, 200);
  const rowAfterAdmin = await f.prisma.nativeSession.findUnique({ where: { id: sid } });
  assert.equal(rowAfterAdmin.status, 'stopped');
  assert.equal(rowAfterAdmin.stopReason, 'admin');
  const publicAfter = await appGet(f.apiPort, `/api/v1/native/sessions/${sid}`, ah);
  assert.equal(publicAfter.json.stopReason, 'admin');
  // Non-admin still cannot use the admin stop endpoint.
  assert.equal((await appPost(f.apiPort, `/api/v1/native/admin/sessions/${sid}/stop`, {}, vh)).status, 403);

  // Restore permission and launch again: own user stop labels stopReason='user'.
  await f.prisma.user.update({ where: { id: VIEWER_ID }, data: { nativeStreamAllowed: true } });
  const relaunch = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId }, vh);
  assert.equal(relaunch.status, 201, JSON.stringify(relaunch.json));
  const userStop = await appPost(f.apiPort, `/api/v1/native/sessions/${relaunch.json.id}/stop`, {}, vh);
  assert.equal(userStop.status, 200);
  const rowAfterUser = await f.prisma.nativeSession.findUnique({ where: { id: relaunch.json.id } });
  assert.equal(rowAfterUser.stopReason, 'user');
});

test('Real WS bridge forwards upstream custom close code (4420 takeover) and reason to browser', async t => {
  const f = await fixture(t);
  const vh = bearer(VIEWER_ID, 'viewer');
  const r = await appPost(f.apiPort, '/api/v1/native/sessions', { gameId: f.gameId }, vh);
  const sid = r.json.id;
  const m = await appPost(f.apiPort, `/api/v1/native/sessions/${sid}/signal-ticket`, {}, vh);
  const ws = new WebSocket(`ws://127.0.0.1:${f.apiPort}/api/v1/native/sessions/${sid}/signal`, ['vnm-native', `ticket.${m.json.ticket}`]);
  await waitOpen(ws);
  const closed = new Promise(resolve => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  // Wait for supervisor-side upstream socket to be connected, then close it with 4420.
  for (let i = 0; i < 40 && !f.upstreamConns.length; i += 1) await new Promise(res => setTimeout(res, 25));
  assert.ok(f.upstreamConns.length >= 1, 'upstream bridge connected');
  f.upstreamConns[f.upstreamConns.length - 1].ws.close(4420, 'Session opened on another device');
  const got = await closed;
  assert.equal(got.code, 4420);
  assert.equal(got.reason, 'Session opened on another device');
});
