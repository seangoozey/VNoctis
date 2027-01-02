const builderUrl = () => process.env.BUILDER_URL || 'http://vnm-builder:3002';
const pendingPreparations = new Map();

async function responseError(response) {
  let detail = `Builder request failed (${response.status})`;
  try {
    const body = await response.json();
    if (body.detail || body.message) detail = body.detail || body.message;
  } catch { /* Preserve the HTTP failure when the worker did not return JSON. */ }
  return new Error(detail);
}

export async function gameSdkStatus(app, game, targetOverride = null) {
  const query = new URLSearchParams({ gamePath: game.directoryPath });
  if (game.sdkTargetRelease) query.set('targetRelease', game.sdkTargetRelease);
  if (targetOverride) query.set('targetRelease', targetOverride);
  const response = await fetch(`${builderUrl()}/sdk/status?${query}`, {
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw await responseError(response);
  return response.json();
}

async function activeSdkJob(app, release) {
  const jobs = await app.prisma.workJob.findMany({
    where: { kind: 'sdk', status: { in: ['queued', 'running'] } },
    orderBy: { createdAt: 'asc' },
  });
  return jobs.find(job => JSON.parse(job.input).release === release) || null;
}

/** Create or reuse the dedicated SDK job required before a build can run. */
export async function prepareGameSdk(app, game, ownerId, targetOverride = null) {
  const status = await gameSdkStatus(app, game, targetOverride);
  if (status.cached) return { status, job: null };
  if (status.status === 'configured') {
    throw new Error(`The configured Ren'Py SDK ${status.configuredVersion} is unavailable. Restore the server SDK volume before building.`);
  }
  const target = status.targetRelease || status.release;
  const pending = pendingPreparations.get(target);
  if (pending) return pending;
  const preparation = (async () => {
    let job = await activeSdkJob(app, target);
    if (!job) {
      job = await app.jobRunner.create({
        kind: 'sdk', ownerId, gameId: game.id,
        title: `Ren'Py SDK ${target}`,
        input: { release: target, gameVersion: status.gameVersion, ...(status.policy ? { policy: status.policy } : {}) },
      });
      await app.jobRunner.log(job.id, `[queued] Preparing Ren'Py SDK ${target} for ${game.vndbTitle || game.extractedTitle}.`);
    }
    return { status: { ...status, status: 'preparing' }, job };
  })().finally(() => pendingPreparations.delete(target));
  pendingPreparations.set(target, preparation);
  return preparation;
}

export function registerSdkJobs(app) {
  app.jobRunner.register('sdk', async (job, input, context) => {
    await context.progress({ stage: 'downloading-sdk' });
    await context.log(`[sdk] Downloading Ren'Py SDK ${input.release} and its web runtime from renpy.org.`);
    const response = await fetch(`${builderUrl()}/sdk/prepare`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: job.id, release: input.release }),
      signal: context.signal,
    });
    if (!response.ok) throw await responseError(response);
    const result = await response.json();
    const sdk = result.sdk || {};
    await context.log(`[sdk] Ren'Py ${sdk.version || input.release} is cached at ${sdk.path || 'the managed SDK volume'}.`);
    await context.progress({
      status: 'done', stage: 'done', result: JSON.stringify(result.sdk || {}),
      bytesDone: BigInt(sdk.sizeBytes || 0), bytesTotal: BigInt(sdk.sizeBytes || 0),
      completedAt: new Date(),
    });
  });
}
