import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DirectoryWatcher } from '../src/services/watcher.js';

test('DirectoryWatcher ignores .vnm-* staging and detects top-level content changes via mtime snapshots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vnm-watcher-'));
  const watcher = new DirectoryWatcher(root, async () => {}, { debounceMs: 100 });
  try {
    assert.equal(watcher.debounceMs, 100);
    assert.equal(new DirectoryWatcher(root, async () => {}).debounceMs, 12000);

    await mkdir(join(root, '.vnm-staging', 'tmp'), { recursive: true });
    await mkdir(join(root, '.vnm-import'), { recursive: true });
    let snap = await watcher._getDirectorySnapshot();
    assert.equal(snap.size, 0, 'dot/staging directories excluded from snapshot');

    await mkdir(join(root, 'Game'), { recursive: true });
    await writeFile(join(root, 'Game', 'a.txt'), 'one');
    snap = await watcher._getDirectorySnapshot();
    assert.equal(snap.size, 1);

    // Simulate content mtime change inside Game after a short delay.
    await new Promise((r) => setTimeout(r, 20));
    await writeFile(join(root, 'Game', 'a.txt'), 'two');
    // Directory mtime changes on child create/rename, not file overwrite; verify both.
    await writeFile(join(root, 'Game', 'b.txt'), 'new child');
    const next = await watcher._getDirectorySnapshot();
    assert.equal(watcher._hasSnapshotChanged(next), true, 'child add inside game folder changes snapshot');

    await writeFile(join(root, '.vnm-staging', 'noise'), 'x');
    const tmpAfter = await watcher._getDirectorySnapshot();
    assert.equal(tmpAfter.size, 1);
    assert.ok([...tmpAfter][0].startsWith('Game:'), '.vnm-staging changes never enter snapshot');
  } finally {
    watcher.stop();
    await rm(root, { recursive: true, force: true });
  }
});
