"""Plugin discovery, compatibility planning, and deterministic phase execution."""

from __future__ import annotations

import heapq
import importlib
import json
from pathlib import Path
from typing import Any, Iterable

from plugins.context import PluginContext, PluginExecutionError, PluginViolation
from plugins.manifest_schema import ManifestError, validate_manifest


class PluginCompatibilityError(RuntimeError):
    """Pre-build failure: a required plugin is incompatible or selected plugins conflict."""

    def __init__(self, plugin_id: str, reason: str, failure_stage: str = "plugin-compatibility"):
        super().__init__(f"Plugin compatibility failure ({plugin_id}): {reason}")
        self.plugin_id = plugin_id
        self.reason = reason
        self.failure_stage = failure_stage


class PluginPlan:
    def __init__(self, lane: str, host_version: str, host_release: str | None):
        self.lane = lane
        self.host_version = host_version
        self.host_release = host_release
        self.entries: dict[str, dict[str, Any]] = {}
        self.ordered_ids: list[str] = []
        self.params_by_plugin: dict[str, dict] = {}
        self.logs: list[str] = []

    def drain_logs(self) -> list[str]:
        lines = list(self.logs)
        self.logs.clear()
        return lines


def load_init_bands(plugins_root: str | Path | None = None) -> dict[str, list[int]]:
    root = Path(plugins_root) if plugins_root is not None else Path(__file__).resolve().parent
    data = json.loads((root / "init_bands.json").read_text(encoding="utf-8"))
    bands: dict[str, list[int]] = {}
    used: list[tuple[int, int, str]] = []
    for name, pair in data.items():
        if not isinstance(pair, list) or len(pair) != 2 or not all(isinstance(v, int) for v in pair) or pair[0] > pair[1]:
            raise ManifestError(f"Invalid init band for {name}: {pair!r}")
        for lo, hi, other in used:
            if pair[0] <= hi and lo <= pair[1]:
                raise ManifestError(f"Overlapping init bands: {name} {pair} overlaps {other} {[lo, hi]}")
        used.append((pair[0], pair[1], name))
        bands[name] = pair
    return bands


def _as_manifest_list(manifests: dict[str, dict] | Iterable[dict]) -> list[dict]:
    if isinstance(manifests, dict):
        return list(manifests.values())
    return list(manifests)


def discover_plugins(plugins_root: str | Path | None = None) -> dict[str, dict[str, Any]]:
    """Load and strictly validate all plugin packages, checking cross-plugin ownership."""
    root = Path(plugins_root) if plugins_root is not None else Path(__file__).resolve().parent
    bands = load_init_bands(root)
    manifests: dict[str, dict[str, Any]] = {}
    overlay_owners: dict[str, list[tuple[str, set[str]]]] = {}
    shell_owners: dict[str, list[tuple[str, set[str]]]] = {}

    if not root.is_dir():
        raise ManifestError(f"Plugins directory not found: {root}")

    for child in sorted(root.iterdir(), key=lambda p: p.name):
        manifest_path = child / "plugin.json"
        if not child.is_dir() or not manifest_path.is_file() or child.name.startswith("_"):
            continue
        if not (child / "apply.py").is_file():
            raise ManifestError(f"Plugin package {child.name} is missing apply.py")
        try:
            raw = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ManifestError(f"Cannot read {manifest_path}: {exc}") from exc
        m = validate_manifest(raw, directory_name=child.name)
        pid = m["id"]
        if pid in manifests:
            raise ManifestError(f"Duplicate plugin id: {pid}")
        lanes_set = set(m["supportedLanes"])
        for rel in m["ownsOverlayFiles"]:
            for other_pid, other_lanes in overlay_owners.get(rel, []):
                if lanes_set & other_lanes:
                    raise ManifestError(f"Overlay ownership conflict on {rel}: {other_pid} vs {pid}")
            overlay_owners.setdefault(rel, []).append((pid, lanes_set))
        for rel in m["ownsShellFiles"]:
            for other_pid, other_lanes in shell_owners.get(rel, []):
                if lanes_set & other_lanes:
                    raise ManifestError(f"Shell ownership conflict on {rel}: {other_pid} vs {pid}")
            shell_owners.setdefault(rel, []).append((pid, lanes_set))
        if m["initPriority"] is not None:
            if pid not in bands:
                raise ManifestError(f"{pid}: initPriority {m['initPriority']} has no band in init_bands.json")
            lo, hi = bands[pid]
            if not (lo <= m["initPriority"] <= hi):
                raise ManifestError(f"{pid}: initPriority {m['initPriority']} outside allocated band [{lo}, {hi}]")
        manifests[pid] = m

    for pid, m in manifests.items():
        for dep in m["requires"]:
            if dep not in manifests:
                raise ManifestError(f"{pid}: unknown required plugin {dep!r}")
        for other in m["conflictsWith"]:
            if other not in manifests:
                raise ManifestError(f"{pid}: unknown conflicting plugin {other!r}")
    return manifests


def _load_plugin_module(plugin_id: str):
    return importlib.import_module(f"plugins.{plugin_id}.apply")


def _make_context(m: dict, *, lane: str, host_version: str, host_release: str | None,
                  host_sdk_path, overlay_dir, output_dir, source_game_path,
                  game_facts, source_profile, params, shared, provenance) -> PluginContext:
    return PluginContext(
        manifest=m, lane=lane, host_version=host_version, host_release=host_release,
        host_sdk_path=host_sdk_path, overlay_dir=overlay_dir, output_dir=output_dir,
        source_game_path=source_game_path, game_facts=game_facts, source_profile=source_profile,
        params=params or {}, shared=shared, provenance=provenance,
    )


def select_and_plan(
    manifests: dict[str, dict] | Iterable[dict],
    *,
    lane: str,
    host_version: str,
    host_sdk_path: str | Path,
    overlay_dir: str | Path,
    host_release: str | None = None,
    source_game_path: str | Path | None = None,
    game_facts: dict | None = None,
    source_profile: str = "unknown",
    enabled_overrides: dict[str, bool] | None = None,
    params_by_plugin: dict[str, dict] | None = None,
) -> PluginPlan:
    """Select plugins and run all compatibility checks before web_build is invoked."""
    items = sorted(_as_manifest_list(manifests), key=lambda m: m["id"])
    plan = PluginPlan(lane, host_version, host_release or host_version)
    overrides = enabled_overrides or {}
    plan.params_by_plugin = params_by_plugin or {}

    skipped: dict[str, str] = {}
    enabled_map: dict[str, bool] = {}

    for m in items:
        pid = m["id"]
        enabled = bool(m["defaultEnabled"])
        if pid in overrides and not m["required"]:
            enabled = bool(overrides[pid])
        elif m["required"]:
            enabled = True
        enabled_map[pid] = enabled

        entry = {
            "manifest": m,
            "selected": False,
            "reason": None,
            "shared": {},
            "provenance": {},
            "phase_results": {},
        }
        plan.entries[pid] = entry

        reason: str | None = None
        if not enabled:
            reason = "disabled"
        elif lane not in m["supportedLanes"]:
            reason = "lane-incompatible"
        elif m["supportedHostVersions"] is not None and host_version not in m["supportedHostVersions"] \
                and (host_release or host_version) not in m["supportedHostVersions"]:
            reason = "host-version-mismatch"
        else:
            ctx = _make_context(
                m, lane=lane, host_version=host_version, host_release=host_release,
                host_sdk_path=host_sdk_path, overlay_dir=overlay_dir, output_dir=None,
                source_game_path=source_game_path, game_facts=game_facts,
                source_profile=source_profile, params=plan.params_by_plugin.get(pid, {}),
                shared=entry["shared"], provenance=entry["provenance"],
            )
            try:
                try:
                    module = _load_plugin_module(pid)
                except ModuleNotFoundError as exc:
                    if exc.name in (f"plugins.{pid}", f"plugins.{pid}.apply"):
                        module = None
                    else:
                        raise
                check = getattr(module, "check", None) if module is not None else None
                if callable(check):
                    ok, detail = check(ctx)
                    if not ok:
                        reason = detail or "host-fingerprint-mismatch"
            except Exception as exc:
                reason = f"compatibility-check-error: {str(exc)[:200]}"

        if reason is not None:
            skipped[pid] = reason

    # Dependency skip propagation (to fixed point).
    changed = True
    while changed:
        changed = False
        for m in items:
            pid = m["id"]
            if pid in skipped:
                continue
            for dep in m["requires"]:
                if dep not in enabled_map or dep in skipped:
                    skipped[pid] = f"dependency-skipped: {dep}"
                    changed = True
                    break

    # Required plugin incompatibilities abort before web_build — except on lanes
    # the plugin does not target at all (each lane supplies its own base shell).
    for pid, reason in skipped.items():
        m = plan.entries[pid]["manifest"]
        if m["required"] and lane in m["supportedLanes"]:
            raise PluginCompatibilityError(pid, reason)

    # Conflict resolution (symmetric closure) on remaining selected plugins.
    conflict_map: dict[str, set[str]] = {m["id"]: set(m["conflictsWith"]) for m in items}
    for pid in list(conflict_map):
        for other in list(conflict_map[pid]):
            conflict_map.setdefault(other, set()).add(pid)
    selected_pre = [pid for pid in sorted(plan.entries) if pid not in skipped]
    for i, pid in enumerate(selected_pre):
        for other in selected_pre[i + 1:]:
            if other in conflict_map.get(pid, set()):
                raise PluginCompatibilityError(pid, f"plugin-conflict with {other}", failure_stage="plugin-conflict")

    # Topological sort over selected subgraph with (priority, id) heap.
    selected_set = set(selected_pre)
    indegree = {pid: 0 for pid in selected_set}
    dependents: dict[str, list[str]] = {pid: [] for pid in selected_set}
    for pid in selected_set:
        for dep in plan.entries[pid]["manifest"]["requires"]:
            if dep in selected_set:
                indegree[pid] += 1
                dependents[dep].append(pid)

    heap: list[tuple[int, str]] = []
    for pid in selected_set:
        if indegree[pid] == 0:
            m = plan.entries[pid]["manifest"]
            heapq.heappush(heap, (m["priority"], pid))

    ordered: list[str] = []
    while heap:
        _, pid = heapq.heappop(heap)
        ordered.append(pid)
        for child in sorted(dependents[pid]):
            indegree[child] -= 1
            if indegree[child] == 0:
                m = plan.entries[child]["manifest"]
                heapq.heappush(heap, (m["priority"], child))

    if len(ordered) != len(selected_set):
        remaining = sorted(selected_set - set(ordered))
        raise PluginCompatibilityError(remaining[0], f"dependency cycle involving {remaining}", failure_stage="plugin-conflict")

    plan.ordered_ids = ordered
    for pid in ordered:
        plan.entries[pid]["selected"] = True
    for pid, reason in skipped.items():
        plan.entries[pid]["reason"] = reason
        plan.logs.append(f"[plugins] {pid} skipped: {reason}")
    return plan


def _normalize_result(result: Any) -> tuple[str, str | None]:
    if result is None:
        return "applied", None
    if isinstance(result, bool):
        return ("applied", None) if result else ("skipped", "declined")
    if isinstance(result, dict) and result.get("status") in ("applied", "skipped"):
        reason = result.get("reason")
        return result["status"], (str(reason) if reason is not None else None)
    return "applied", None


def execute_phase(plan: PluginPlan, phase: str, *, overlay_dir: str | Path,
                  host_sdk_path: str | Path, output_dir: str | Path | None = None,
                  source_game_path: str | Path | None = None,
                  game_facts: dict | None = None, source_profile: str = "unknown",
                  lane: str | None = None, host_version: str | None = None,
                  host_release: str | None = None) -> list[dict[str, Any]]:
    """Execute selected plugins for one phase in deterministic order.

    A plugin selected to run that raises always fails the candidate build via
    PluginExecutionError — half-shimmed overlays are never silently shipped.
    """
    records: list[dict[str, Any]] = []
    for pid in plan.ordered_ids:
        entry = plan.entries[pid]
        m = entry["manifest"]
        if not entry["selected"] or phase not in m["phases"]:
            continue

        if phase == "shell" and "overlay" in m["phases"]:
            overlay_result = entry["phase_results"].get("overlay")
            if overlay_result is None or overlay_result["status"] != "applied":
                status, reason = "skipped", "overlay-not-applied"
                entry["phase_results"][phase] = {"status": status, "reason": reason}
                records.append({"id": pid, "version": m["version"], "phase": phase, "status": status, "reason": reason})
                plan.logs.append(f"[plugins] {pid} ({phase}) skipped: {reason}")
                continue

        module = _load_plugin_module(pid)
        fn = getattr(module, "apply_overlay" if phase == "overlay" else "apply_shell", None)
        ctx = _make_context(
            m, lane=lane or plan.lane, host_version=host_version or plan.host_version,
            host_release=host_release or plan.host_release,
            host_sdk_path=host_sdk_path, overlay_dir=overlay_dir,
            output_dir=output_dir, source_game_path=source_game_path, game_facts=game_facts,
            source_profile=source_profile, params=plan.params_by_plugin.get(pid, {}),
            shared=entry["shared"], provenance=entry["provenance"],
        )
        try:
            if not callable(fn):
                raise RuntimeError(f"plugin declares phase {phase} but apply.py has no entrypoint for it")
            status, reason = _normalize_result(fn(ctx))
            entry["phase_results"][phase] = {"status": status, "reason": reason}
            records.append({"id": pid, "version": m["version"], "phase": phase, "status": status, "reason": reason})
            if status == "applied":
                plan.logs.append(f"[plugins] {pid} ({phase}) applied")
            else:
                plan.logs.append(f"[plugins] {pid} ({phase}) skipped: {reason or 'unspecified'}")
        except Exception as exc:
            entry["phase_results"][phase] = {"status": "failed", "reason": str(exc)[:500]}
            records.append({"id": pid, "version": m["version"], "phase": phase, "status": "failed", "reason": str(exc)[:500]})
            plan.logs.append(f"[plugins] {pid} ({phase}) failed: {str(exc)[:300]}")
            raise PluginExecutionError(pid, phase, exc) from exc
    return records


def plugin_summary(plan: PluginPlan) -> list[dict[str, Any]]:
    """Compact per-plugin summary safe to persist on candidate metadata."""
    out: list[dict[str, Any]] = []
    for pid, entry in sorted(plan.entries.items()):
        m = entry["manifest"]
        phases = entry["phase_results"]
        reason = entry["reason"]
        if not entry["selected"]:
            status = "skipped"
        elif not phases:
            status, reason = "not-run", None
        elif any(v["status"] == "failed" for v in phases.values()):
            status = "failed"
        elif all(v["status"] == "skipped" for v in phases.values()):
            status = "skipped"
            reason = next((v["reason"] for v in phases.values() if v["reason"]), reason)
        else:
            status = "applied"
            reasons = [f"{ph}:{v['reason']}" for ph, v in phases.items() if v["status"] == "skipped" and v["reason"]]
            reason = "; ".join(reasons) if reasons else None
        item: dict[str, Any] = {
            "id": pid, "version": m["version"], "status": status, "reason": reason,
        }
        if len(m["phases"]) > 1 and phases:
            item["phases"] = {ph: v["status"] for ph, v in phases.items()}
        out.append(item)
    return out
