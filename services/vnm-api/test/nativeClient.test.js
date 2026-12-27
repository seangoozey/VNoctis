import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeClient } from '../src/services/nativeClient.js';

test('nativeClient createSession allows 900s build window while status uses default timeout', async () => {
  const timeouts = [];
  const origTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => { timeouts.push(ms); return origTimeout(ms); };
  try {
    const client = createNativeClient({
      baseUrl: 'http://sup:8080',
      internalToken: 'x'.repeat(32),
      timeoutMs: 20_000,
      fetchImpl: async () => ({ ok: true, json: async () => ({ id: 's1' }) }),
    });
    await client.createSession({ gameId: 'a'.repeat(32) });
    await client.health();
    assert.equal(timeouts[0], 900_000);
    assert.equal(timeouts[1], 20_000);
  } finally {
    AbortSignal.timeout = origTimeout;
  }
});

test('nativeClient distinguishes timeouts (NATIVE_TIMEOUT) from connection failures (NATIVE_UNAVAILABLE)', async () => {
  const timeoutClient = createNativeClient({
    baseUrl: 'http://sup:8080',
    internalToken: 'x'.repeat(32),
    fetchImpl: async () => { throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }); },
  });
  await assert.rejects(() => timeoutClient.createSession({ gameId: 'a'.repeat(32) }), (err) => {
    assert.equal(err.code, 'NATIVE_TIMEOUT');
    assert.equal(err.statusCode, 504);
    assert.doesNotMatch(err.message, /unreachable/i);
    return true;
  });

  const downClient = createNativeClient({
    baseUrl: 'http://sup:8080',
    internalToken: 'x'.repeat(32),
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED 172.16.0.5:8080'); },
  });
  await assert.rejects(() => downClient.health(), (err) => {
    assert.equal(err.code, 'NATIVE_UNAVAILABLE');
    assert.equal(err.statusCode, 503);
    assert.equal(err.message, 'Native supervisor is unreachable.');
    return true;
  });
});

test('nativeClient stopSession forwards optional reason query parameter', async () => {
  const urls = [];
  const client = createNativeClient({
    baseUrl: 'http://sup:8080',
    internalToken: 'x'.repeat(32),
    fetchImpl: async (url, opts) => { urls.push([url, opts.method]); return { ok: true, json: async () => ({ status: 'stopped' }) }; },
  });
  await client.stopSession('s1', 'admin');
  await client.stopSession('s2');
  assert.equal(urls[0][0], 'http://sup:8080/internal/sessions/s1/stop?reason=admin');
  assert.equal(urls[0][1], 'POST');
  assert.equal(urls[1][0], 'http://sup:8080/internal/sessions/s2/stop');
});
