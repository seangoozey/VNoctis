"""Discrete overlay and shell optimization plugin system."""

from plugins.context import (
    PluginContext,
    PluginExecutionError,
    PluginViolation,
)
from plugins.manifest_schema import KNOWN_LANES, ManifestError, validate_manifest
from plugins.registry import (
    PluginCompatibilityError,
    PluginPlan,
    discover_plugins,
    execute_phase,
    load_init_bands,
    plugin_summary,
    select_and_plan,
)

__all__ = [
    "KNOWN_LANES",
    "ManifestError",
    "validate_manifest",
    "PluginContext",
    "PluginViolation",
    "PluginExecutionError",
    "PluginCompatibilityError",
    "PluginPlan",
    "discover_plugins",
    "load_init_bands",
    "select_and_plan",
    "execute_phase",
    "plugin_summary",
]
