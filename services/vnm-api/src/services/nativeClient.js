/**
 * Internal HTTP client for the vnm-native supervisor.
 * Attaches X-VNM-Native-Token on every request. Never exposes internal token or
 * Docker details in thrown error messages.
 */
export function createNativeClient({ baseUrl, internalToken, fetchImpl, timeoutMs = 20000 }) {
  const root = String(baseUrl || 'http://vnm-native:8080').replace(/\/+$/, '');
  const doFetch = fetchImpl || globalThis.fetch;

  async function call(method, path, body, timeoutMsOverride) {
    const headers = {
      'X-VNM-Native-Token': internalToken || '',
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    let res;
    try {
      res = await doFetch(`${root}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMsOverride || timeoutMs),
      });
    } catch (err) {
      // AbortSignal.timeout raises TimeoutError (and caller abort raises AbortError):
      // a slow build is NOT an unreachable supervisor — report timeout honestly.
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      const wrapped = new Error(
        isTimeout
          ? 'Native supervisor request timed out while preparing the session (runtime build may still be running).'
          : 'Native supervisor is unreachable.',
      );
      wrapped.statusCode = isTimeout ? 504 : 503;
      wrapped.code = isTimeout ? 'NATIVE_TIMEOUT' : 'NATIVE_UNAVAILABLE';
      wrapped.causeMessage = err?.message || String(err);
      throw wrapped;
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    if (!res.ok) {
      const detail = typeof data?.detail === 'string' ? data.detail : (data?.message || `Native supervisor HTTP ${res.status}`);
      const err = new Error(detail);
      err.statusCode = res.status;
      err.code = data?.code || 'NATIVE_SUPERVISOR_ERROR';
      if (data?.existingSessionId) err.existingSessionId = data.existingSessionId;
      throw err;
    }
    return data;
  }

  return {
    isConfigured() {
      return Boolean(root && internalToken);
    },
    health() {
      return call('GET', '/internal/health');
    },
    listSessions() {
      return call('GET', '/internal/sessions');
    },
    getSession(id) {
      return call('GET', `/internal/sessions/${encodeURIComponent(id)}`);
    },
    createSession(payload) {
      // First launch / post-update launch may build the WebRTC runtime image from
      // source (apt + pip layers can take several minutes cold). Give it headroom
      // comparable to Docker build timeout so the UI never aborts a healthy build
      // at 2 minutes and misreports it as "supervisor unreachable".
      return call('POST', '/internal/sessions', payload, Math.max(timeoutMs, 900_000));
    },
    stopSession(id, reason) {
      const qs = reason ? `?reason=${encodeURIComponent(reason)}` : '';
      return call('POST', `/internal/sessions/${encodeURIComponent(id)}/stop${qs}`, {});
    },
    runtimeRebuild() {
      return call('POST', '/internal/runtime/rebuild', {}, Math.max(timeoutMs, 900_000));
    },
  };
}

export function nativeWebSocketUpstreamUrl(baseUrl, sessionId) {
  const u = new URL(baseUrl || 'http://vnm-native:8080');
  const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProto}//${u.host}/internal/sessions/${encodeURIComponent(sessionId)}/signal`;
}
