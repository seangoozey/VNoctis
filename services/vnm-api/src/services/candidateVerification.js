/**
 * Candidate verification helpers, idempotent auto-promotion, and startup
 * crash-recovery reconciliation for reversible candidate/active directory swaps.
 */

import { readdir, readFile, rename, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { getWebBuilderFlags } from './featureFlags.js';
import { monkeypatchBlocksAutoPromote } from './preflight.js';
import {
  activeBuildRoot,
  promoteCandidateBuild,
  safeWebBuildPath,
  serializeCandidate,
} from './buildArtifacts.js';

export const PLAYWRIGHT_TERMINAL_STATUSES = new Set(['passed', 'failed', 'timeout', 'error', 'not-run']);
const promoteLocks = new Map();

async function withCandidateLock(candidateId, fn) {
  const prior = promoteLocks.get(candidateId) || Promise.resolve();
  const run = prior.catch(() => {}).then(fn);
  promoteLocks.set(candidateId, run.catch(() => {}));
  try { return await run; }
  finally { if (promoteLocks.get(candidateId) === run) promoteLocks.delete(candidateId); }
}

/**
 * Promote a candidate once for a given producing job. Re-checks fresh DB state
 * inside a per-candidate lock so duplicate callbacks or double-clicks never
 * perform a second filesystem swap.
 */
export async function promoteCandidateOnce(fastify, candidateId, { expectedJobId = null, actorUserId = null, reason = null } = {}) {
  return withCandidateLock(candidateId, async () => {
    const fresh = await fastify.prisma.webBuildCandidate.findUnique({ where: { id: candidateId } });
    if (!fresh || fresh.removedAt || fresh.promotedAt || fresh.buildStatus !== 'succeeded') return { promoted: false, reason: 'not-promotable' };
    if (expectedJobId && fresh.jobId !== expectedJobId) return { promoted: false, reason: 'job-superseded' };
    if (!fresh.jobId) return { promoted: false, reason: 'missing-job' };
    const game = await fastify.prisma.game.findUnique({ where: { id: fresh.gameId } });
    if (!game) return { promoted: false, reason: 'game-missing' };
    if (game.activeBuildJobId === fresh.jobId) return { promoted: false, reason: 'already-promoted' };
    const updated = await promoteCandidateBuild(fastify, game, fresh, actorUserId, { reason: reason || `Promoted candidate ${fresh.id}` });
    return { promoted: true, game: updated };
  });
}

export async function autoPromoteIfEligible(fastify, candidateId, expectedJobId = null, log = console) {
  const flags = getWebBuilderFlags();
  if (!flags.playwrightGate) return { promoted: false, reason: 'gate-disabled' };
  const row = await fastify.prisma.webBuildCandidate.findUnique({ where: { id: candidateId } }).catch(() => null);
  if (!row || row.removedAt || row.buildStatus !== 'succeeded') return { promoted: false, reason: 'not-succeeded' };
  if (row.promoteOnPass !== true) return { promoted: false, reason: 'opt-out' };
  if (row.playwrightStatus !== 'passed') return { promoted: false, reason: 'playwright-not-passed' };
  if (expectedJobId && row.jobId !== expectedJobId) return { promoted: false, reason: 'job-superseded' };
  const gameForScreen = await fastify.prisma.game.findUnique({ where: { id: row.gameId } }).catch(() => null);
  if (gameForScreen && monkeypatchBlocksAutoPromote(gameForScreen.webPreflightJson)) {
    return { promoted: false, reason: 'monkeypatch-screen-blocked' };
  }
  try {
    return await promoteCandidateOnce(fastify, candidateId, {
      expectedJobId: expectedJobId || row.jobId,
      reason: `Auto-promoted verified candidate ${candidateId}`,
    });
  } catch (err) {
    log?.warn?.({ err: err?.message || String(err), candidateId }, 'Candidate auto-promotion failed — candidate kept for manual action');
    return { promoted: false, reason: 'promote-error' };
  }
}

export async function requestCandidateVerification(fastify, game, row, actorUserId = null) {
  if (!row || row.removedAt || row.buildStatus !== 'succeeded' || row.promotedAt) {
    throw Object.assign(new Error('Only a built candidate with files on disk can be verified.'), { statusCode: 409, code: 'CANDIDATE_NOT_BUILT' });
  }
  if (row.playwrightStatus === 'running' || row.playwrightStatus === 'queued') {
    throw Object.assign(new Error('Verification is already running for this candidate.'), { statusCode: 409, code: 'CANDIDATE_VERIFICATION_RUNNING' });
  }
  const previousStatus = row.playwrightStatus || 'not-run';
  await fastify.prisma.webBuildCandidate.update({
    where: { id: row.id },
    data: { playwrightStatus: 'running' },
  });
  const builderBase = process.env.BUILDER_URL || 'http://vnm-builder:3002';
  try {
    const res = await fetch(`${builderBase}/verify-candidate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateId: row.id, gameId: game.id, dirName: row.dirName }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw Object.assign(new Error(`Builder rejected verification (${res.status}).`), { statusCode: 502 });
    }
  } catch (err) {
    await fastify.prisma.webBuildCandidate.update({
      where: { id: row.id },
      data: { playwrightStatus: previousStatus },
    }).catch(() => {});
    if (err?.statusCode) throw err;
    throw Object.assign(new Error(`Could not reach builder to verify candidate: ${err?.message || err}`), { statusCode: 502, code: 'VERIFIER_UNREACHABLE' });
  }
  const fresh = await fastify.prisma.webBuildCandidate.findUnique({ where: { id: row.id } });
  return { candidate: serializeCandidate(fresh || { ...row, playwrightStatus: 'running' }), actorUserId };
}

export async function applyCandidateVerificationResult(fastify, candidateId, gameId, playwrightStatus, playwrightSummary, log = console) {
  const allowed = new Set(['passed', 'failed', 'timeout', 'error']);
  if (!allowed.has(playwrightStatus)) {
    throw Object.assign(new Error('Invalid playwrightStatus.'), { statusCode: 400, code: 'INVALID_PLAYWRIGHT_STATUS' });
  }
  const row = await fastify.prisma.webBuildCandidate.findUnique({ where: { id: candidateId } }).catch(() => null);
  if (!row || (gameId && row.gameId !== gameId)) {
    throw Object.assign(new Error('Candidate not found.'), { statusCode: 404, code: 'CANDIDATE_NOT_FOUND' });
  }
  if (row.removedAt || row.buildStatus !== 'succeeded') return { ok: true, ignored: true };
  const text = typeof playwrightSummary === 'string' ? playwrightSummary : JSON.stringify(playwrightSummary ?? null);
  await fastify.prisma.webBuildCandidate.update({
    where: { id: candidateId },
    data: { playwrightStatus, playwrightSummary: text === undefined ? null : text, verifiedAt: new Date() },
  });
  await autoPromoteIfEligible(fastify, candidateId, row.jobId, log);
  const updated = await fastify.prisma.webBuildCandidate.findUnique({ where: { id: candidateId } });
  return { ok: true, candidate: serializeCandidate(updated) };
}

async function existsDir(p) {
  return stat(p).then(s => s.isDirectory()).catch(() => false);
}

/**
 * Idempotent startup reconciliation for reversible candidate/active swaps.
 * Filesystem renames happen before DB commits in promotion, so on crash:
 *  1. Leftover .vnm-staging/promote-<cid> is restored to whichever side is missing.
 *  2. Active build directory .vnm-build.json (candidateId + jobId) is treated as
 *     authoritative for Game.activeBuildJobId when the swap landed on disk.
 */
export async function reconcileCandidatePromotions(prisma, log = console, rootPath = null) {
  const root = rootPath || process.env.WEB_BUILDS_PATH || '/web-builds';
  const summary = { restoredSwaps: 0, syncedGames: 0, repairedRows: 0, errors: 0 };
  const resolveUnderRoot = (rel) => (rootPath ? join(rootPath, rel) : safeWebBuildPath(rel));

  // 1. Restore interrupted staging swaps without ever deleting build folders.
  const stagingRoot = safeWebBuildPath('.vnm-staging');
  try {
    const stagingPath = rootPath ? join(rootPath, '.vnm-staging') : stagingRoot;
    const entries = await readdir(stagingPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('promote-')) continue;
      const cid = entry.name.slice('promote-'.length);
      if (!/^[a-f0-9-]{36}$/i.test(cid)) continue;
      const row = await prisma.webBuildCandidate.findUnique({ where: { id: cid } }).catch(() => null);
      if (!row || row.promotedAt) continue;
      const stagingDir = join(stagingPath, entry.name);
      const candDir = resolveUnderRoot(row.dirName);
      const game = await prisma.game.findUnique({ where: { id: row.gameId } }).catch(() => null);
      const activeDir = game ? activeBuildRoot(game) : null;
      try {
        if (activeDir && !(await existsDir(activeDir)) && (await existsDir(stagingDir))) {
          await rename(stagingDir, activeDir);
          summary.restoredSwaps++;
        } else if (!(await existsDir(candDir)) && (await existsDir(stagingDir))) {
          await rename(stagingDir, candDir);
          summary.restoredSwaps++;
        } else {
          // Both sides present: leave contents intact, remove only an empty dir.
          await rmdir(stagingDir).catch(() => {});
        }
      } catch (err) {
        summary.errors++;
        log?.warn?.({ err: err?.message }, 'Swap staging reconciliation skipped');
      }
    }
  } catch { /* staging root missing is normal */ }

  // 2. Sync Game DB pointers from active build markers when disk swap already completed.
  let gameDirs = [];
  try { gameDirs = await readdir(root, { withFileTypes: true }); } catch { return summary; }
  for (const entry of gameDirs) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'logs') continue;
    const activeDir = join(root, entry.name);
    let marker = null;
    try {
      const raw = JSON.parse(await readFile(join(activeDir, '.vnm-build.json'), 'utf8'));
      if (raw && raw.version === 1) marker = raw;
    } catch { marker = null; }
    if (!marker?.candidateId || typeof marker.jobId !== 'string' || !marker.jobId) continue;
    try {
      const game = await prisma.game.findUnique({ where: { id: marker.gameId } });
      if (!game) continue;
      if (game.activeBuildJobId === marker.jobId && game.webArtifactState === 'present') continue;
      const promotedRow = await prisma.webBuildCandidate.findUnique({ where: { id: marker.candidateId } }).catch(() => null);
      // Only trust marker if it matches a known candidate row OR an existing job on this game.
      if (promotedRow && promotedRow.gameId !== game.id) continue;
      await prisma.game.update({
        where: { id: game.id },
        data: {
          buildStatus: 'built',
          webArtifactState: 'present',
          webArtifactUpdatedAt: new Date(),
          webArtifactReason: null,
          builtAt: marker.builtAt ? new Date(marker.builtAt) : (promotedRow?.builtAt || game.builtAt || new Date()),
          builtSdkTarget: marker.sdkTarget || promotedRow?.sdkTarget || game.builtSdkTarget || null,
          activeBuildJobId: marker.jobId,
          webBuildPath: `/web-builds/${entry.name}`,
          webBuildDirName: entry.name,
          activeWebLane: marker.lane || promotedRow?.lane || game.activeWebLane || null,
          activeWebOfflineSupported: marker.offlineSupported != null
            ? Boolean(marker.offlineSupported)
            : (promotedRow?.offlineSupported == null ? game.activeWebOfflineSupported : Boolean(promotedRow.offlineSupported)),
        },
      });
      summary.syncedGames++;
    } catch (err) {
      summary.errors++;
      log?.warn?.({ err: err?.message, candidateId: marker.candidateId }, 'Active marker reconciliation failed');
    }
  }

  // 3. Repair pre-fix "Frankenstein" candidate rows left by promotion overwriting
  // slot metadata from the displaced build while keeping the promoted build's
  // Playwright summary/hostSdkVersion. Disk marker is the identity of the files
  // physically in that slot. Healthy builder markers carry sdkTarget === hostSdkVersion,
  // so healthy rows never match this signature.
  try {
    const rows = typeof prisma.webBuildCandidate?.findMany === 'function'
      ? await prisma.webBuildCandidate.findMany({
        where: { removedAt: null, promotedAt: null, playwrightStatus: { in: ['passed', 'failed', 'timeout', 'error'] } },
        take: 500,
      }).catch(() => [])
      : [];
    for (const row of rows) {
      try {
        const raw = await readFile(join(resolveUnderRoot(row.dirName), '.vnm-build.json'), 'utf8');
        const m = JSON.parse(raw);
        if (!m || m.version !== 1 || typeof m.sdkTarget !== 'string' || !m.sdkTarget) continue;
        if (!row.hostSdkVersion || m.sdkTarget === row.hostSdkVersion) continue;
        if (m.sdkTarget !== row.sdkTarget) continue;
        await prisma.webBuildCandidate.update({
          where: { id: row.id },
          data: {
            playwrightStatus: 'not-run',
            playwrightSummary: null,
            verifiedAt: null,
            hostSdkVersion: m.hostSdkVersion || m.sdkTarget,
            lane: m.lane || row.lane || null,
            promoteOnPass: false,
          },
        });
        summary.repairedRows++;
      } catch { /* no marker on disk for this slot — leave row alone */ }
    }
  } catch { /* best-effort repair pass */ }

  return summary;
}
