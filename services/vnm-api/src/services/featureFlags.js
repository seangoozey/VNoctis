export function parseBoolFlag(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

export function py3ModernHostRelease(env = process.env) {
  const raw = String(env.PY3_MODERN_HOST_SDK || '').trim();
  return /^\d+\.\d+\.\d+$/.test(raw) ? raw : '8.6.2';
}

export function getWebBuilderFlags(env = process.env) {
  const pluginRegistry = parseBoolFlag(env.WEB_PLUGIN_REGISTRY, false);
  const templateShellHooks = parseBoolFlag(env.WEB_TEMPLATE_SHELL_HOOKS, false);
  return {
    pluginRegistry,
    laneRouting: parseBoolFlag(env.WEB_LANE_ROUTING, false),
    templateShellHooks,
    flagMismatch: pluginRegistry !== templateShellHooks,
    py3ModernHostSdk: py3ModernHostRelease(env),
    playwrightGate: parseBoolFlag(env.WEB_PLAYWRIGHT_GATE, false),
    autoPromoteRequiresPass: parseBoolFlag(env.WEB_AUTO_PROMOTE_REQUIRES_PASS, true),
  };
}
