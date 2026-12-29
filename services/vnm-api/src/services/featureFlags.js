export function parseBoolFlag(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

export function getWebBuilderFlags(env = process.env) {
  return {
    pluginRegistry: parseBoolFlag(env.WEB_PLUGIN_REGISTRY, false),
    laneRouting: parseBoolFlag(env.WEB_LANE_ROUTING, false),
    templateShellHooks: parseBoolFlag(env.WEB_TEMPLATE_SHELL_HOOKS, false),
    playwrightGate: parseBoolFlag(env.WEB_PLAYWRIGHT_GATE, false),
    autoPromoteRequiresPass: parseBoolFlag(env.WEB_AUTO_PROMOTE_REQUIRES_PASS, true),
  };
}
