import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stageLabels } from '../src/utils/jobLog.js';

const source = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('SDK jobs have distinct stages and log labels', () => {
  assert.equal(stageLabels['selecting-sdk'], 'Selecting matching Ren’Py SDK');
  assert.equal(stageLabels['downloading-sdk'], 'Downloading Ren’Py SDK');
  assert.match(source('src/pages/Jobs.jsx'), /SDK download/);
  assert.match(source('src/pages/BuildLog.jsx'), /SDK Download Log/);
});

test('build cards expose SDK status and admin dashboard exposes safe cache removal', () => {
  const progress = source('src/components/BuildProgress.jsx');
  assert.equal((progress.match(/<GameSdkStatus gameId=\{gameId\} \/>/g) || []).length, 2);
  assert.match(source('src/components/GameDetailModal.jsx'), /<CompressionOptions gameId=\{gameId\} onChange=\{handleCompressionChange\} \/>[\s\S]{0,220}<GameSdkStatus gameId=\{gameId\} \/>/);
  assert.match(source('src/components/GameSdkStatus.jsx'), /Start Build will queue the download automatically/);
  assert.match(source('src/components/GameSdkStatus.jsx'), /Use original SDK/);
  assert.match(source('src/components/GameSdkStatus.jsx'), /Target release/);
  assert.match(source('src/pages/Dashboard.jsx'), /!isOffline && isAdmin && <SdkCache \/>/);
  const cache = source('src/components/SdkCache.jsx');
  assert.match(cache, /Remove cached SDK/);
  assert.match(cache, /Playable game builds are untouched/);
  assert.match(cache, /can download this SDK again/);
  assert.match(cache, /item\.isDefault \|\| item\.inUse \|\| Boolean\(item\.jobId\)/);
  assert.match(cache, /Live2D support for all SDK versions/);
  assert.match(cache, /Install Web support/);
  assert.match(cache, /api\.upload\(`\/sdk\/support\/\$\{kind\}`, formData\)/);
});
