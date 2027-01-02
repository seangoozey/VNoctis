"""Strict, dependency-free validation for plugin.json manifests."""

from __future__ import annotations

import re
from typing import Any

KNOWN_LANES = ("py3-modern", "py2-pyapp")
KNOWN_PHASES = ("overlay", "shell")
OFFLINE_IMPACTS = ("none", "affects-inventory", "requires-offline-support")

_ID_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$")


class ManifestError(ValueError):
    """Raised when a plugin manifest is malformed or conflicts at discovery."""


def safe_relpath(value: Any) -> bool:
    if not isinstance(value, str) or not value or len(value) > 512:
        return False
    if value.startswith("/") or "\\" in value or ":" in value or "\x00" in value:
        return False
    parts = value.split("/")
    return all(part not in ("", ".", "..") for part in parts)


def _require(condition: bool, message: str):
    if not condition:
        raise ManifestError(message)


def _str_list(value: Any, field: str, allow_empty: bool = True) -> list[str]:
    _require(isinstance(value, list), f"{field} must be a list of strings")
    _require(allow_empty or len(value) > 0, f"{field} must not be empty")
    for item in value:
        _require(isinstance(item, str) and item, f"{field} entries must be non-empty strings")
    _require(len(set(value)) == len(value), f"{field} must not contain duplicate entries")
    return list(value)


def validate_manifest(data: Any, directory_name: str | None = None) -> dict[str, Any]:
    _require(isinstance(data, dict), "plugin manifest must be a JSON object")
    plugin_id = data.get("id")
    _require(isinstance(plugin_id, str) and bool(_ID_RE.match(plugin_id)), f"invalid plugin id {plugin_id!r} (expected snake_case)")
    if directory_name is not None:
        _require(plugin_id == directory_name, f"plugin id {plugin_id!r} must match directory name {directory_name!r}")

    version = data.get("version")
    _require(isinstance(version, str) and bool(_VERSION_RE.match(version)), f"{plugin_id}: version must be semver-ish x.y.z")
    _require(data.get("apiVersion") == 1, f"{plugin_id}: apiVersion must be 1")

    title = data.get("title", plugin_id)
    _require(isinstance(title, str) and bool(title.strip()), f"{plugin_id}: title must be a non-empty string")

    phases = _str_list(data.get("phases"), "phases", allow_empty=False)
    _require(set(phases).issubset(set(KNOWN_PHASES)), f"{plugin_id}: phases must be a subset of {list(KNOWN_PHASES)}")

    lanes = _str_list(data.get("supportedLanes"), "supportedLanes", allow_empty=False)
    _require(set(lanes).issubset(set(KNOWN_LANES)), f"{plugin_id}: unsupported supportedLanes value in {lanes}")

    supported_host_versions = data.get("supportedHostVersions")
    if supported_host_versions is not None:
        _str_list(supported_host_versions, "supportedHostVersions", allow_empty=False)

    for bool_field, default in (("defaultEnabled", True), ("required", False), ("modifiesExistingScripts", False)):
        if bool_field in data:
            _require(isinstance(data[bool_field], bool), f"{plugin_id}: {bool_field} must be a boolean")

    requires = _str_list(data.get("requires", []), "requires")
    _require(plugin_id not in requires, f"{plugin_id}: plugin cannot require itself")
    conflicts = _str_list(data.get("conflictsWith", []), "conflictsWith")
    _require(plugin_id not in conflicts, f"{plugin_id}: plugin cannot conflict with itself")

    priority = data.get("priority", 100)
    _require(isinstance(priority, int) and not isinstance(priority, bool), f"{plugin_id}: priority must be an integer")

    init_priority = data.get("initPriority")
    if init_priority is not None:
        _require(isinstance(init_priority, int) and not isinstance(init_priority, bool) and -1000 <= init_priority <= 9999,
                 f"{plugin_id}: initPriority must be an integer within [-1000, 9999]")

    owns_overlay = _str_list(data.get("ownsOverlayFiles", []), "ownsOverlayFiles")
    owns_shell = _str_list(data.get("ownsShellFiles", []), "ownsShellFiles")
    for rel in owns_overlay + owns_shell:
        _require(safe_relpath(rel), f"{plugin_id}: unsafe owned path {rel!r}")

    runtime_markers = data.get("runtimeMarkers", [])
    _require(isinstance(runtime_markers, list) and all(isinstance(x, str) for x in runtime_markers),
             f"{plugin_id}: runtimeMarkers must be a list of strings")

    offline_impact = data.get("offlineImpact", "none")
    _require(offline_impact in OFFLINE_IMPACTS, f"{plugin_id}: offlineImpact must be one of {list(OFFLINE_IMPACTS)}")

    normalized = dict(data)
    normalized.update({
        "title": title,
        "phases": phases,
        "supportedLanes": lanes,
        "supportedHostVersions": supported_host_versions,
        "defaultEnabled": data.get("defaultEnabled", True),
        "required": data.get("required", False),
        "modifiesExistingScripts": data.get("modifiesExistingScripts", False),
        "requires": requires,
        "conflictsWith": conflicts,
        "priority": priority,
        "initPriority": init_priority,
        "ownsOverlayFiles": owns_overlay,
        "ownsShellFiles": owns_shell,
        "runtimeMarkers": runtime_markers,
        "offlineImpact": offline_impact,
    })
    return normalized
