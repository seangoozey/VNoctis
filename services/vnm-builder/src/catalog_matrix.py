#!/usr/bin/env python3
"""Stratified catalog validation matrix for the lane-based web builder.

Usage (static read-only analysis — safe anywhere):
    python /app/src/catalog_matrix.py --manifest samples.json --out /tmp/matrix/run1

Optional isolated build + Playwright runs (run INSIDE the Linux vnm-builder
container; uses a private temporary web_builds_path, never touches active
/web-builds folders, never talks to the VNoctis database or API):
    WEB_PLUGIN_REGISTRY=true WEB_TEMPLATE_SHELL_HOOKS=true WEB_LANE_ROUTING=true \
      python /app/src/catalog_matrix.py --manifest samples.json --out /tmp/matrix/run1 --build

Privacy contract:
- Reports use ONLY the manifest label (or generated `sample-01` codename) and
  sanitized numeric/boolean facts. Source directory names, file paths, patch
  titles, and exception path strings are never emitted (paths redacted).
- Source game folders are never modified: preflight is read-only and normalizer
  runs on a disposable overlay built via preflight.prepare_preflight_overlay.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import shutil
import tempfile
import time
import uuid
from pathlib import Path

from lanes import assert_coherent_web_flags, lane_for_engine_version, lane_host_release
from preflight import extract_overlay_archives, prepare_preflight_overlay, scan_game_preflight
from script_normalizer import normalize_game_overlay, source_profile_for_engine
from plugins import PluginCompatibilityError, discover_plugins, plugin_summary, select_and_plan
from sdk_policy import release_version

DEFAULT_MANIFEST_LABEL = "sample-{index:02d}"


def _safe_label(raw, index: int) -> str:
    if raw is None or str(raw).strip() == "":
        return DEFAULT_MANIFEST_LABEL.format(index=index)
    label = str(raw).strip()
    if not re.fullmatch(r"[A-Za-z0-9_. -]{1,64}", label):
        raise ValueError(f"Sample label {label!r} must be 1-64 simple characters (letters, digits, space, _, -, .)")
    return label


def load_manifest(path: str | Path) -> tuple[list[dict], dict]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    raw_samples = data.get("samples") if isinstance(data, dict) else data
    if not isinstance(raw_samples, list) or not raw_samples:
        raise ValueError("Catalog matrix manifest must contain a non-empty 'samples' list.")
    samples: list[dict] = []
    seen_labels: set[str] = set()
    for i, item in enumerate(raw_samples, 1):
        if isinstance(item, str):
            item = {"path": item}
        if not isinstance(item, dict) or not item.get("path"):
            raise ValueError(f"Sample #{i} must be an object with a 'path'.")
        label = _safe_label(item.get("label"), i)
        if label in seen_labels:
            raise ValueError(f"Duplicate sample label {label!r}; labels must be unique.")
        seen_labels.add(label)
        lane = item.get("lane")
        if lane is not None and lane not in ("py3-modern", "py2-pyapp"):
            raise ValueError(f"Sample {label} has invalid lane {lane!r}.")
        samples.append({
            "label": label,
            "path": str(Path(item["path"]).resolve()),
            "lane": lane,
            "sdkTarget": item.get("sdkTarget"),
        })
    options = data.get("options", {}) if isinstance(data, dict) else {}
    return samples, options


def _redact(text: str | None, hidden_paths: list[str]) -> str | None:
    if text is None:
        return None
    out = str(text)
    for p in sorted((p for p in hidden_paths if p), key=len, reverse=True):
        for variant in {p, p.replace("\\", "/"), p.replace("/", "\\")}:
            out = out.replace(variant, "<game-or-work-path>")
    out = out.replace("\n", " | ")
    return out[:600]


def _plugin_plan_for(lane: str, host_release: str, host_sdk_path: Path | None,
                    overlay_dir: Path, game_path: str, engine_version: str | None,
                    offline_supported: bool, source_profile: str) -> dict:
    profiles = {"py2-7.0-7.4", "py2-7.5", "py2-7.6-7.8", "py3-8.x", "unknown"}
    sp = source_profile if source_profile in profiles else "unknown"
    try:
        manifests = discover_plugins()
        plan = select_and_plan(
            manifests, lane=lane, host_version=host_release, host_release=host_release,
            host_sdk_path=host_sdk_path or (overlay_dir.parent / "_missing_host_sdk"),
            overlay_dir=overlay_dir, source_game_path=game_path,
            game_facts={"engineVersion": engine_version, "offlineSupported": offline_supported},
            source_profile=sp,
        )
        selected = list(plan.ordered_ids)
        skipped = {pid: entry["reason"] for pid, entry in plan.entries.items() if not entry["selected"]}
        return {"ok": True, "applied": selected, "skipped": skipped, "summary": plugin_summary(plan)}
    except PluginCompatibilityError as exc:
        return {"ok": False, "planError": str(exc), "failureStage": getattr(exc, "failure_stage", "plugin-compatibility")}


def analyze_sample(builder, sample: dict, *, lane_routing: bool, plugin_registry: bool,
                   work_root: Path) -> dict:
    """Read-only static analysis on a disposable overlay (never writes to source)."""
    game_path = sample["path"]
    hidden = [game_path]
    pre = scan_game_preflight(builder, game_path, target_override=sample.get("sdkTarget"))
    engine_version = pre.get("engineVersion")
    lane = resolve_sample_lane(sample.get("lane"), engine_version, plugin_registry, lane_routing)
    offline_supported = True if lane == "py3-modern" else False
    host_release = lane_host_release(lane) if plugin_registry else (pre.get("targetRelease") or None)
    source_profile = source_profile_for_engine(engine_version)

    checks = pre.get("checks") or {}
    video = checks.get("video") or {}
    non_browser = checks.get("nonBrowserApis") or {}
    mp = pre.get("monkeypatchScreen") or {}

    work = work_root / f"preflight-{sample['label']}-{uuid.uuid4().hex[:8]}"
    try:
        overlay = _prepare_matrix_overlay(game_path, work)
        norm = normalize_game_overlay(str(overlay / "game"), source_profile=source_profile)
        hidden.append(str(work))
        plan_info = _plugin_plan_for(
            lane, host_release or "", Path(builder.sdk_path) if lane_host_release(lane) == release_version(getattr(builder, "sdk_version", "")) else None,
            overlay, game_path, engine_version, offline_supported, source_profile,
        ) if plugin_registry else {"ok": True, "applied": [], "skipped": {}, "summary": None}
    finally:
        shutil.rmtree(work, ignore_errors=True)

    return {
        "label": sample["label"],
        "engineVersion": engine_version,
        "sourceProfile": source_profile,
        "policyTargetRelease": pre.get("targetRelease"),
        "policy": pre.get("policy"),
        "preflightSchemaVersion": pre.get("schemaVersion"),
        "riskLevel": pre.get("riskLevel"),
        "lane": lane,
        "laneOverride": sample.get("lane"),
        "hostRelease": host_release,
        "offlineSupported": offline_supported if plugin_registry else True,
        "saveDomainLaneDefault": "default" if lane == "py3-modern" else "py2",
        "monkeypatch": {
            "level": mp.get("level", "none"),
            "highRisk": bool(mp.get("highRisk")),
            "nativeOnly": bool(mp.get("nativeOnly")),
            "totalFindings": int(mp.get("totalFindings") or 0),
            "statementNames": list(mp.get("statementNames") or []),
            "topFindings": [
                {"ruleId": f.get("ruleId"), "symbol": f.get("symbol"), "line": f.get("line"), "level": f.get("level")}
                for f in (mp.get("findings") or [])[:5]
            ],
        },
        "video": {
            "count": video.get("count", 0),
            "usesMovieApi": bool(video.get("usesMovieApi")),
            "strippedCount": video.get("strippedCount", 0),
        },
        "nativePluginCount": int((pre.get("counts") or {}).get("nativePlugins") or 0),
        "nonBrowserCounts": {
            k: ((non_browser.get(k) or {}).get("count", 0))
            for k in ("ctypes", "subprocess", "socket", "threading")
        },
        "normalizer": {
            "normalizerVersion": norm.get("normalizerVersion"),
            "totalRewrites": norm.get("totalRewrites", 0),
            "filesRewritten": norm.get("filesRewritten", 0),
            "byRule": norm.get("byRule") or {},
            "speakersDiscovered": norm.get("speakersDiscovered", 0),
        },
        "plugins": plan_info,
    }


def _prepare_matrix_overlay(game_path: str, work: Path) -> Path:
    """Disposable overlay for normalizer dry-run; never writes to source files.

    Linux uses preflight's symlink overlay (atomic os.replace in the normalizer
    breaks links). Windows hosts without symlink privilege fall back to copying
    .rpy/.rpym and hardlinking (or copying) .rpa archives only.
    """
    try:
        return prepare_preflight_overlay(None, game_path, work, None, None)
    except OSError:
        shutil.rmtree(work, ignore_errors=True)
    overlay = work / "game-src"
    (overlay / "game").mkdir(parents=True, exist_ok=True)
    src_game = Path(game_path) / "game"
    if src_game.is_dir():
        for p in src_game.rglob("*"):
            if not p.is_file() or p.suffix.lower() not in (".rpy", ".rpym", ".rpa"):
                continue
            rel = p.relative_to(src_game)
            dest = overlay / "game" / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            if p.suffix.lower() in (".rpy", ".rpym"):
                shutil.copy2(p, dest)
            else:
                try:
                    os.link(p, dest)
                except OSError:
                    shutil.copy2(p, dest)
    extract_overlay_archives(overlay, work)
    return overlay


def resolve_sample_lane(explicit_lane: str | None, engine_version: str | None,
                        plugin_registry: bool, lane_routing: bool) -> str:
    if explicit_lane:
        return explicit_lane
    if plugin_registry and lane_routing:
        return lane_for_engine_version(engine_version)
    return "py3-modern"


async def run_isolated_build(builder, sample: dict, analysis: dict, *, work_root: Path,
                             compress_assets: bool, keep_builds: bool) -> dict:
    """Run build_game into a private temporary web_builds_path with API callbacks stubbed."""
    hidden = [sample["path"], str(work_root)]
    run_root = work_root / f"build-{sample['label']}-{uuid.uuid4().hex[:8]}"
    run_root.mkdir(parents=True, exist_ok=True)
    orig_web_builds = builder.web_builds_path
    orig_patch_storage = builder.patch_storage_path
    orig_logs_dir = getattr(builder, "logs_dir", None)
    calls: list[dict] = []
    logs: list[str] = []

    async def fake_notify(job_id, status, *args, **kwargs):
        calls.append({"status": status, "args": list(args), **kwargs})

    async def log_line(line: str):
        logs.append(str(line))

    builder.web_builds_path = run_root / "web-builds"
    builder.patch_storage_path = run_root / "patches"
    if orig_logs_dir is not None:
        builder.logs_dir = run_root / "logs"
        builder.logs_dir.mkdir(parents=True, exist_ok=True)
    builder.web_builds_path.mkdir(parents=True, exist_ok=True)
    builder._notify_api_status = fake_notify  # type: ignore[method-assign]

    t0 = time.monotonic()
    error_text = None
    result_dict: dict = {}
    try:
        result_dict = await builder.build_game(
            job_id=f"cm-{uuid.uuid4().hex[:12]}",
            game_id="0" * 32,
            game_path=sample["path"],
            log_callback=log_line,
            compress_assets=compress_assets,
            force_recompress=False,
            patches=[],
            sdk_target=None,
            target_subdir=f"catalog-{sample['label']}",
            lane=analysis["lane"] if os.environ.get("WEB_PLUGIN_REGISTRY", "").lower() in ("1", "true", "yes", "on") else None,
            candidate_id=str(uuid.uuid4()),
        )
    except Exception as exc:  # noqa: BLE001 - record failure evidence in matrix
        error_text = str(exc)
    elapsed_s = round(time.monotonic() - t0, 2)

    failed_cb = next((c for c in reversed(calls) if c.get("status") == "failed"), None)
    done_cb = next((c for c in reversed(calls) if c.get("status") == "done"), None)
    cb_extra = ((done_cb or failed_cb) or {}).get("extra") or {}
    web_build_elapsed = None
    web_build_rc = None
    for line in logs:
        m = re.search(r"web_build exited with code (\d+) after ([\d.]+)s", line)
        if m:
            web_build_rc = int(m.group(1))
            web_build_elapsed = float(m.group(2))

    out = {
        "status": "passed-build" if result_dict and not failed_cb else "failed-build",
        "buildGameElapsedSec": elapsed_s,
        "webBuildRc": web_build_rc if web_build_rc is not None else (0 if done_cb else cb_extra.get("exitCode")),
        "webBuildElapsedSec": web_build_elapsed,
        "failureStage": (failed_cb or {}).get("stage") if failed_cb else None,
        "error": _redact(error_text or ((failed_cb or {}).get("error")) if failed_cb else None, hidden + [str(run_root)]),
        "hostSdkVersion": result_dict.get("hostSdkVersion") or cb_extra.get("hostSdkVersion"),
        "lane": result_dict.get("lane") or cb_extra.get("lane"),
        "offlineSupported": result_dict.get("offlineSupported"),
        "videoExternalizedCount": result_dict.get("videoExternalizedCount", cb_extra.get("videoExternalizedCount")),
        "sizeBytes": result_dict.get("sizeBytes") or (done_cb or {}).get("size_bytes"),
        "normalizerSummary": (lambda n: {k: n.get(k) for k in ("normalizerVersion", "totalRewrites", "filesRewritten", "byRule")} if isinstance(n, dict) else None)(result_dict.get("normalizerSummary") or cb_extra.get("normalizerSummary")),
        "pluginSummary": result_dict.get("pluginSummary") or cb_extra.get("pluginSummary"),
        "playwrightStatus": result_dict.get("playwrightStatus") or cb_extra.get("playwrightStatus"),
        "playwrightSummary": result_dict.get("playwrightSummary") or cb_extra.get("playwrightSummary"),
    }
    builder.web_builds_path = orig_web_builds
    builder.patch_storage_path = orig_patch_storage
    if orig_logs_dir is not None:
        builder.logs_dir = orig_logs_dir
    if not keep_builds:
        shutil.rmtree(run_root, ignore_errors=True)
    return out


def render_markdown(report: dict) -> str:
    meta = report["meta"]
    lines = [
        "# Web builder catalog validation matrix",
        "",
        f"- Generated: {meta['generatedAt']}",
        f"- Flags: pluginRegistry={meta['pluginRegistry']}, laneRouting={meta['laneRouting']}, "
        f"playwrightGate={meta['playwrightGate']}",
        f"- py3-modern pinned host: `{meta['py3ModernHostRelease']}` · py2-pyapp host: `7.6.3`",
        f"- Build runs included: `{meta['buildIncluded']}` (baseline unpatched game scripts; compression configurable)",
        "",
        "| Label | Engine | Lane | Host SDK | MP level | Norm rewrites | Plugins OK | Build | Web build s | Playwright |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for row in report["samples"]:
        static = row.get("static") or row
        b = row.get("build") or {}
        lane = static.get("lane") or "?"
        host = static.get("hostRelease") or "?"
        mp_level = (static.get("monkeypatch") or {}).get("level", "?")
        norm_rw = (static.get("normalizer") or {}).get("totalRewrites", 0)
        plugins = static.get("plugins") or {}
        p_ok = "yes" if plugins.get("ok") else "NO"
        b_status = b.get("status", "not-run")
        b_time = b.get("webBuildElapsedSec")
        pw = b.get("playwrightStatus") or "not-run"
        lines.append(
            f"| {row['label']} | {static.get('engineVersion') or '?'} | {lane} | {host} | {mp_level} "
            f"| {norm_rw} | {p_ok} | {b_status} | {b_time if b_time is not None else '—'} | {pw} |"
        )
    lines.append("")
    for row in report["samples"]:
        static = row.get("static") or row
        b = row.get("build") or {}
        lines.append(f"### {row['label']}")
        lines.append(f"- Source profile: `{static.get('sourceProfile')}` · policy target: `{static.get('policyTargetRelease')}` ({static.get('policy')})")
        mp = static.get("monkeypatch") or {}
        lines.append(f"- Monkeypatch: level `{mp.get('level')}` ({mp.get('totalFindings')} findings); statements: {mp.get('statementNames') or '[]'}")
        for f in mp.get("topFindings") or []:
            lines.append(f"  - `{f.get('level')}` {f.get('ruleId')} `{f.get('symbol')}` (line {f.get('line')})")
        plugins = static.get("plugins") or {}
        if plugins.get("planError"):
            lines.append(f"- Plugin plan error: {plugins.get('planError')}")
        skipped = plugins.get("skipped") or {}
        if skipped:
            lines.append(f"- Skipped plugins: {', '.join(f'`{k}` ({v})' for k, v in sorted(skipped.items()))}")
        vid = static.get("video") or {}
        lines.append(f"- Video: {vid.get('count')} files (Movie API={vid.get('usesMovieApi')}); nonBrowser: {static.get('nonBrowserCounts')}")
        if b:
            lines.append(f"- Build: `{b.get('status')}` rc={b.get('webBuildRc')} stage={b.get('failureStage')} hostSdk={b.get('hostSdkVersion')} sizeBytes={b.get('sizeBytes')}")
            if b.get("error"):
                lines.append(f"- Build error: `{b['error']}`")
            if b.get("playwrightSummary"):
                lines.append(f"- Playwright summary: `{json.dumps(b['playwrightSummary'], ensure_ascii=True)}`")
        lines.append("")
    return "\n".join(lines)


def build_matrix_report(samples: list[dict], *, builder, options: dict, do_build: bool,
                        keep_builds: bool, work_root: Path) -> dict:
    from datetime import datetime, timezone
    plugin_registry = bool(options.get("pluginRegistry", False))
    lane_routing = bool(options.get("laneRouting", False))
    if plugin_registry:
        assert_coherent_web_flags()
    playwright_gate = bool(options.get("playwrightGate", False))
    rows = []
    for sample in samples:
        static = analyze_sample(
            builder, sample, lane_routing=lane_routing,
            plugin_registry=plugin_registry, work_root=work_root,
        )
        row = {"label": sample["label"], "static": static}
        if do_build:
            row["build"] = asyncio.run(run_isolated_build(
                builder, sample, static, work_root=work_root,
                compress_assets=bool(sample.get("compressAssets", options.get("compressAssets", False))),
                keep_builds=keep_builds,
            ))
        rows.append(row)
    report = {
        "schemaVersion": 1,
        "meta": {
            "generatedAt": datetime.now(timezone.utc).isoformat(),
            "pluginRegistry": plugin_registry,
            "laneRouting": lane_routing,
            "playwrightGate": playwright_gate,
            "py3ModernHostRelease": lane_host_release("py3-modern"),
            "buildIncluded": bool(do_build),
        },
        "samples": rows,
    }
    return report


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Catalog compatibility matrix for lane-based web builder.")
    parser.add_argument("--manifest", required=True, help="JSON manifest path (kept private; never committed).")
    parser.add_argument("--out", required=True, help="Output path prefix (writes <prefix>.json and <prefix>.md).")
    parser.add_argument("--work-dir", default=None, help="Scratch work directory (created if omitted; cleaned of temp overlays).")
    parser.add_argument("--build", action="store_true", help="Also run isolated web_build + optional Playwright runs.")
    parser.add_argument("--keep-builds", action="store_true", help="Keep isolated build outputs under --work-dir (never production web-builds).")
    parser.add_argument("--sdk-path", default=None, help="Default Ren'Py SDK path (defaults to RENPY_SDK_PATH or /renpy-sdk).")
    args = parser.parse_args(argv)

    samples, manifest_options = load_manifest(args.manifest)
    flags_plugin = os.environ.get("WEB_PLUGIN_REGISTRY", "").strip().lower() in ("1", "true", "yes", "on")
    flags_lanes = os.environ.get("WEB_LANE_ROUTING", "").strip().lower() in ("1", "true", "yes", "on")
    flags_pw = os.environ.get("WEB_PLAYWRIGHT_GATE", "").strip().lower() in ("1", "true", "yes", "on")
    options = dict(manifest_options)
    options["pluginRegistry"] = flags_plugin
    options["laneRouting"] = flags_lanes
    options["playwrightGate"] = flags_pw

    own_temp = args.work_dir is None
    work_root = Path(args.work_dir or tempfile.mkdtemp(prefix="vnm-catalog-matrix-"))
    work_root.mkdir(parents=True, exist_ok=True)
    try:
        from builder import RenPyBuilder
        sdk_path = args.sdk_path or os.environ.get("RENPY_SDK_PATH", "/renpy-sdk")
        games_path = os.environ.get("GAMES_PATH", "/games")
        # Builder's web_builds_path is overridden per-run for --build and only used
        # as fallback for patch paths in static preflight (patches=[] here).
        builder = RenPyBuilder(sdk_path=sdk_path, games_path=games_path, web_builds_path=str(work_root / "_isolated_web_builds"), api_url="http://127.0.0.1:9")
        report = build_matrix_report(
            samples, builder=builder, options=options, do_build=args.build,
            keep_builds=args.keep_builds, work_root=work_root,
        )
        out_prefix = Path(args.out)
        out_prefix.parent.mkdir(parents=True, exist_ok=True)
        out_prefix.with_suffix(".json").write_text(json.dumps(report, indent=2, ensure_ascii=True) + "\n", encoding="utf-8")
        out_prefix.with_suffix(".md").write_text(render_markdown(report) + "\n", encoding="utf-8")
        print(f"Catalog matrix written: {out_prefix.with_suffix('.md')} (+ .json)")
        return 0
    finally:
        if own_temp:
            shutil.rmtree(work_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
