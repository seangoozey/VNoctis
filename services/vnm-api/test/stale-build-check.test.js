import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkStaleBuilds } from '../src/services/buildOrchestrator.js';

test('stale check ignores Ren\'py runtime logs/saves/cache but flags real source changes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vnm-stale-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const builtAt = new Date(Date.now() - 3600_000);
  const later = new Date(builtAt.getTime() + 60_000);

  const writeAt = async (rel, content = 'x') => {
    const full = join(root, rel);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, content);
    await utimes(full, later, later);
  };

  const dirLogOnly = join(root, 'LogOnly');
  await mkdir(dirLogOnly, { recursive: true });
  await writeAt('LogOnly/log.txt', 'native run log');
  await writeAt('LogOnly/traceback.txt', 'crash log');
  await writeAt('LogOnly/errors.txt', 'error log');
  await writeAt('LogOnly/game/saves/persistent', 'save');
  await writeAt('LogOnly/game/cache/screens.rpyb', 'cache');
  await writeAt('LogOnly/renpy/__pycache__/main.cpython-312.pyc', 'pyc');

  const dirChanged = join(root, 'ScriptChanged');
  await mkdir(dirChanged, { recursive: true });
  await writeAt('ScriptChanged/log.txt', 'native run log');
  await writeAt('ScriptChanged/game/script.rpy', 'label start: return');

  const games = [
    { id: 'g-log', directoryPath: dirLogOnly, builtAt },
    { id: 'g-src', directoryPath: dirChanged, builtAt },
  ];
  const updated = [];
  const prisma = {
    game: {
      findMany: async () => games,
      update: async ({ where, data }) => { updated.push({ id: where.id, ...data }); },
    },
  };

  const result = await checkStaleBuilds(prisma, root);
  assert.equal(result.checkedCount, 2);
  assert.equal(result.staleCount, 1);
  assert.deepEqual(updated, [{ id: 'g-src', buildStatus: 'stale' }]);
});
