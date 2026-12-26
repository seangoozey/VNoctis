"""Objective bench suite storage, canonical statistics, and CSV export.

Pure-Python module (no FastAPI imports) so statistics and persistence rules are
directly unit-testable in the supervisor's Linux container test suite.

Invariants (from D30 failure lessons):
- Browser-only clocks are used upstream; raw samples are stored verbatim.
- Warm-up samples are stored but excluded from summary counts by default.
- Interrupted samples are tracked separately (never counted as clean timeouts or passes).
- Timeouts are never dropped silently: timeoutCount is reported alongside medians,
  and p95AllCapMs values timeouts at timeoutCapMs so failure-heavy runs cannot look clean.
- Server computes canonical `metrics` summaries; client-supplied `metrics` are ignored.
"""

from __future__ import annotations

import csv
from contextlib import suppress
from datetime import datetime, timezone
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
import secrets
import tempfile
from typing import Any
import uuid

_SAFE_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_CAP_LOG_RE = re.compile(r"capture\+convert avg=([0-9.]+) ms max=([0-9.]+) ms")


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def is_safe_id(value: str | None) -> bool:
    return bool(value and _SAFE_ID.match(value))


def percentile(values: list[float], q: float) -> float | None:
    """Linear-interpolated percentile (numpy-style) over a pre-sorted list."""
    if not values:
        return None
    if len(values) == 1:
        return float(values[0])
    q = max(0.0, min(1.0, float(q)))
    pos = (len(values) - 1) * q
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return float(values[lo])
    frac = pos - lo
    return float(values[lo]) * (1.0 - frac) + float(values[hi]) * frac


def _is_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def summarize_metric(samples: list[dict] | None, timeout_cap_ms: float, exclude_warmup: bool = True) -> dict:
    samples = list(samples or [])
    warmup_count = sum(1 for s in samples if isinstance(s, dict) and s.get("warmup"))
    measured = [
        s for s in samples
        if isinstance(s, dict) and not (exclude_warmup and s.get("warmup"))
    ]
    interrupted_count = sum(1 for s in measured if s.get("interrupted"))
    attempted = [s for s in measured if not s.get("interrupted")]
    ok_vals = sorted(float(s["ms"]) for s in attempted if s.get("ok") and _is_num(s.get("ms")))
    ok_count = len(ok_vals)
    total_count = len(attempted)
    timeout_count = total_count - ok_count

    cap = float(timeout_cap_ms)
    all_vals = sorted(ok_vals + [cap] * timeout_count)

    def r1(v: float | None) -> float | None:
        return round(v, 1) if v is not None else None

    return {
        "okCount": ok_count,
        "totalCount": total_count,
        "timeoutCount": timeout_count,
        "interruptedCount": interrupted_count,
        "warmupCount": warmup_count if exclude_warmup else 0,
        "medianOkMs": r1(percentile(ok_vals, 0.50)),
        "p90OkMs": r1(percentile(ok_vals, 0.90)),
        "p95OkMs": r1(percentile(ok_vals, 0.95)),
        "minMs": r1(ok_vals[0]) if ok_vals else None,
        "maxMs": r1(ok_vals[-1]) if ok_vals else None,
        "p95AllCapMs": r1(percentile(all_vals, 0.95)),
        "timeoutCapMs": cap,
    }


def compute_cpu_percent(stats: dict | None) -> float | None:
    """Docker stats CPU percent over the window between precpu_stats and cpu_stats."""
    if not isinstance(stats, dict):
        return None
    cpu = (stats.get("cpu_stats") or {}).get("cpu_usage") or {}
    precpu = (stats.get("precpu_stats") or {}).get("cpu_usage") or {}
    total = cpu.get("total_usage")
    pre_total = precpu.get("total_usage")
    if total is None or pre_total is None:
        return None
    cpu_delta = total - pre_total
    sys_now = (stats.get("cpu_stats") or {}).get("system_cpu_usage")
    sys_pre = (stats.get("precpu_stats") or {}).get("system_cpu_usage")
    if sys_now is None or sys_pre is None:
        return None
    sys_delta = sys_now - sys_pre
    online = (stats.get("cpu_stats") or {}).get("online_cpus")
    if not online:
        per_cpu = cpu.get("percpu_usage") or []
        online = len(per_cpu) or 1
    if cpu_delta <= 0 or sys_delta <= 0:
        return None
    return round((cpu_delta / sys_delta) * online * 100.0, 2)


def parse_capture_stats_from_logs(log_text: str) -> dict:
    if not log_text:
        return {}
    matches = _CAP_LOG_RE.findall(log_text)
    if not matches:
        return {}
    recent = matches[-5:]
    avgs = [float(a) for a, _ in recent]
    maxes = [float(m) for _, m in recent]
    return {
        "captureConvertAvgMs": round(sum(avgs) / len(avgs), 2),
        "captureConvertMaxMs": round(max(maxes), 2),
    }


def timeout_cap_for(metric_name: str, probe_config: dict | None) -> float:
    pc = probe_config or {}
    if metric_name == "xTail":
        return float(pc.get("xTailTimeoutMs") or 2500)
    if metric_name == "loopRtt":
        return float(pc.get("loopRttTimeoutMs") or 1000)
    return float(pc.get("wsPingTimeoutMs") or 1000)


_VOLATILE_HASH_KEYS = {"id", "importedAt", "importedFromId", "updatedAt"}


def _content_hash(obj: dict) -> str:
    clean = {k: v for k, v in obj.items() if k not in _VOLATILE_HASH_KEYS}
    payload = json.dumps(clean, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(dir=str(path.parent), prefix=".bench-tmp-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
        os.replace(tmp_path, path)
    finally:
        if os.path.exists(tmp_path):
            with suppress(OSError):
                os.remove(tmp_path)


_CASE_COPY_FIELDS = (
    "caseKey", "orderIndex", "scenarioLabel", "config", "status", "skipReason", "error",
    "sessionInfo", "network", "flags", "probeConfig", "subjective",
)


class BenchStore:
    def __init__(self, root_dir: str | Path, max_runs: int = 300):
        self.root = Path(root_dir)
        self.runs_dir = self.root / "runs"
        self.index_path = self.root / "index.json"
        self.runs_dir.mkdir(parents=True, exist_ok=True)
        self.max_runs = max(10, min(5000, int(max_runs or 300)))
        self._runs: dict[str, dict] = {}
        self._load_all()

    def _run_path(self, run_id: str) -> Path:
        return self.runs_dir / f"{run_id}.json"

    def _load_all(self) -> None:
        for path in sorted(self.runs_dir.glob("*.json")):
            try:
                run = json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                continue
            if not isinstance(run, dict) or not is_safe_id(run.get("id")):
                continue
            if run.get("status") == "running":
                run["status"] = "interrupted"
                run["notesInterrupted"] = True
                self._persist_run(run)
            self._runs[run["id"]] = run

    def _stub(self, run: dict) -> dict:
        cases = run.get("cases") or []
        compact = []
        for c in cases:
            m = c.get("metrics") or {}
            ws = m.get("wsPing") or {}
            xt = m.get("xTail") or {}
            compact.append({
                "caseId": c.get("caseId"),
                "caseKey": c.get("caseKey"),
                "scenarioLabel": c.get("scenarioLabel"),
                "status": c.get("status"),
                "resolution": (c.get("config") or {}).get("resolution"),
                "renderMode": (c.get("config") or {}).get("renderMode"),
                "wsPingMedianMs": ws.get("medianOkMs"),
                "wsPingOk": ws.get("okCount", 0),
                "wsPingTotal": ws.get("totalCount", 0),
                "xTailMedianMs": xt.get("medianOkMs"),
                "xTailOk": xt.get("okCount", 0),
                "xTailTotal": xt.get("totalCount", 0),
                "metricKind": xt.get("metricKind"),
            })
        subj = run.get("subjective") or {}
        env = run.get("environment") or {}
        return {
            "id": run.get("id"),
            "createdAt": run.get("createdAt"),
            "finishedAt": run.get("finishedAt"),
            "status": run.get("status"),
            "label": run.get("label"),
            "envPreset": run.get("envPreset"),
            "gameId": run.get("gameId"),
            "uiBuildStamp": run.get("uiBuildStamp"),
            "gitCommit": run.get("gitCommit"),
            "pinned": bool(run.get("pinned")),
            "notes": run.get("notes"),
            "feel": subj.get("feel"),
            "parentRunId": run.get("parentRunId"),
            "protocol": env.get("protocol"),
            "caseSummaries": compact,
        }

    def _persist_run(self, run: dict) -> None:
        self._runs[run["id"]] = run
        run["updatedAt"] = utc_now_iso()
        _atomic_write_json(self._run_path(run["id"]), run)

    def _write_index_and_prune(self) -> None:
        self.prune(persist=False)
        ordered = sorted(self._runs.values(), key=lambda r: r.get("createdAt") or "", reverse=True)
        _atomic_write_json(self.index_path, [self._stub(r) for r in ordered])

    def prune(self, persist: bool = True) -> list[str]:
        candidates = sorted(
            [r for r in self._runs.values() if not r.get("pinned")],
            key=lambda r: r.get("createdAt") or "",
            reverse=True,
        )
        removed = []
        for r in candidates[self.max_runs:]:
            removed.append(r["id"])
            self._runs.pop(r["id"], None)
            p = self._run_path(r["id"])
            if p.exists():
                with suppress(OSError):
                    os.remove(p)
        if persist and removed:
            ordered = sorted(self._runs.values(), key=lambda r: r.get("createdAt") or "", reverse=True)
            _atomic_write_json(self.index_path, [self._stub(r) for r in ordered])
        return removed

    def create_run(self, data: dict | None = None) -> dict:
        data = data if isinstance(data, dict) else {}
        now = utc_now_iso()
        run_id = uuid.uuid4().hex
        run = {
            "schemaVersion": 1,
            "batteryVersion": data.get("batteryVersion") or "v1",
            "id": run_id,
            "runToken": secrets.token_hex(8),
            "createdAt": now,
            "updatedAt": now,
            "finishedAt": None,
            "status": data.get("status") if data.get("status") in ("running", "done", "cancelled", "interrupted") else "running",
            "label": str(data.get("label") or "bench-run")[:200],
            "envPreset": str(data.get("envPreset") or "custom")[:40],
            "gameId": data.get("gameId"),
            "notes": data.get("notes"),
            "pinned": bool(data.get("pinned", False)),
            "parentRunId": data.get("parentRunId") if is_safe_id(data.get("parentRunId")) else None,
            "subjective": data.get("subjective") if isinstance(data.get("subjective"), dict) else {"feel": None, "note": None},
            "uiBuildStamp": data.get("uiBuildStamp"),
            "gitCommit": data.get("gitCommit"),
            "environment": data.get("environment") if isinstance(data.get("environment"), dict) else {},
            "cases": [],
        }
        self._persist_run(run)
        self._write_index_and_prune()
        return run

    def get_run(self, run_id: str) -> dict | None:
        return self._runs.get(run_id) if is_safe_id(run_id) else None

    def list_summaries(self, limit: int = 200, game_id: str | None = None, pinned: bool | None = None) -> list[dict]:
        runs = list(self._runs.values())
        if game_id:
            runs = [r for r in runs if r.get("gameId") == game_id]
        if pinned is not None:
            runs = [r for r in runs if bool(r.get("pinned")) is pinned]
        runs.sort(key=lambda r: r.get("createdAt") or "", reverse=True)
        return [self._stub(r) for r in runs[:max(1, min(2000, int(limit)))]]

    def update_run(self, run_id: str, patch: dict) -> dict | None:
        run = self.get_run(run_id)
        if run is None or not isinstance(patch, dict):
            return None
        for key in ("status", "notes", "label", "subjective", "pinned", "finishedAt"):
            if key in patch:
                run[key] = patch[key]
        self._persist_run(run)
        self._write_index_and_prune()
        return run

    def save_case(self, run_id: str, case_id: str, payload: dict, health_extra: dict | None = None, other_sessions: int | None = None) -> dict | None:
        run = self.get_run(run_id)
        if run is None or not is_safe_id(case_id) or not isinstance(payload, dict):
            return None
        probe_cfg = payload.get("probeConfig") if isinstance(payload.get("probeConfig"), dict) else {}
        status = payload.get("status") or "done"
        raw_samples = payload.get("rawMetrics")
        if not isinstance(raw_samples, dict):
            raw_samples = payload.get("samples") if isinstance(payload.get("samples"), dict) else {}
        samples: dict[str, list] = {}
        metrics: dict[str, dict] = {}
        if status != "skipped":
            for mname, mlist in raw_samples.items():
                if not isinstance(mlist, list):
                    continue
                clean_list = [s for s in mlist if isinstance(s, dict)]
                samples[mname] = clean_list
                summary = summarize_metric(clean_list, timeout_cap_for(mname, probe_cfg))
                meta = (payload.get("metricMeta") or {}).get(mname)
                if isinstance(meta, dict):
                    for k, v in meta.items():
                        if k not in summary and isinstance(v, (str, int, float, bool)):
                            summary[k] = v
                if mname == "loopRtt" and any("via" in s for s in clean_list):
                    summary["byVia"] = {
                        via: summarize_metric([s for s in clean_list if s.get("via") == via], timeout_cap_for(mname, probe_cfg), exclude_warmup=True)
                        for via in ("frame", "periodic")
                    }
                metrics[mname] = summary
        else:
            samples = {k: v for k, v in raw_samples.items() if isinstance(v, list)}

        case = {k: payload[k] for k in _CASE_COPY_FIELDS if k in payload}
        case["caseId"] = case_id
        case["status"] = status
        case["samples"] = samples
        case["metrics"] = metrics
        health = dict(case.get("streamHealth") or payload.get("streamHealth") or {})
        if health_extra:
            health.update(health_extra)
        case["streamHealth"] = health
        if other_sessions is not None:
            flags = dict(case.get("flags") or {})
            flags["otherSessionsRunning"] = other_sessions
            case["flags"] = flags

        cases = list(run.get("cases") or [])
        replaced = False
        for i, c in enumerate(cases):
            if c.get("caseId") == case_id:
                cases[i] = case
                replaced = True
                break
        if not replaced:
            cases.append(case)
        cases.sort(key=lambda c: c.get("orderIndex") if isinstance(c.get("orderIndex"), int) else 0)
        run["cases"] = cases
        self._persist_run(run)
        self._write_index_and_prune()
        return case

    def delete_run(self, run_id: str) -> bool:
        if self.get_run(run_id) is None:
            return False
        self._runs.pop(run_id, None)
        p = self._run_path(run_id)
        if p.exists():
            p.unlink()
        ordered = sorted(self._runs.values(), key=lambda r: r.get("createdAt") or "", reverse=True)
        _atomic_write_json(self.index_path, [self._stub(r) for r in ordered])
        return True

    def export_bundle(self) -> dict:
        ordered = sorted(self._runs.values(), key=lambda r: r.get("createdAt") or "", reverse=True)
        return {"schemaVersion": 1, "exportedAt": utc_now_iso(), "runs": ordered}

    def import_payload(self, payload: Any) -> dict:
        if isinstance(payload, list):
            items = payload
        elif isinstance(payload, dict) and isinstance(payload.get("runs"), list):
            items = payload["runs"]
        elif isinstance(payload, dict) and ("cases" in payload or "id" in payload):
            items = [payload]
        else:
            return {"imported": 0, "skippedDuplicates": 0, "error": "Unrecognized import JSON structure."}

        hash_to_id = {_content_hash(r): rid for rid, r in self._runs.items()}
        imported = 0
        skipped = 0
        for item in items:
            if not isinstance(item, dict):
                continue
            item_copy = json.loads(json.dumps(item))
            # Ensure imported cases have canonical metrics if missing.
            for c in item_copy.get("cases") or []:
                if isinstance(c, dict) and not c.get("metrics") and c.get("status") != "skipped":
                    samples = c.get("samples") or {}
                    c["metrics"] = {
                        m: summarize_metric(v, timeout_cap_for(m, c.get("probeConfig")))
                        for m, v in samples.items() if isinstance(v, list)
                    }
            h = _content_hash(item_copy)
            if h in hash_to_id:
                skipped += 1
                continue
            orig_id = item_copy.get("id")
            if not is_safe_id(orig_id) or orig_id in self._runs:
                if orig_id in self._runs:
                    item_copy["importedFromId"] = orig_id
                item_copy["id"] = uuid.uuid4().hex
            item_copy.setdefault("schemaVersion", 1)
            item_copy.setdefault("batteryVersion", "v1")
            item_copy.setdefault("createdAt", utc_now_iso())
            item_copy.setdefault("cases", [])
            item_copy["importedAt"] = utc_now_iso()
            self._runs[item_copy["id"]] = item_copy
            self._persist_run(item_copy)
            hash_to_id[_content_hash(item_copy)] = item_copy["id"]
            imported += 1
        if imported or skipped:
            self._write_index_and_prune()
        return {"imported": imported, "skippedDuplicates": skipped}


CSV_COLUMNS = [
    "run_id", "created_at", "run_status", "label", "env_preset", "game_id", "ui_build_stamp",
    "scenario_label", "case_id", "case_key", "case_status", "resolution", "render_mode", "game_fps", "bitrate_mbps",
    "gl_renderer", "encoder", "capture_mode", "metric_id", "metric_kind", "seq", "warmup", "ok", "timed_out", "interrupted",
    "value_ms", "ws_ack_ms", "server_draw_ms", "ice_rtt_median_ms",
]


def _fmt(v: Any) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "true" if v else "false"
    return str(v)


def runs_to_csv(runs: list[dict]) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(CSV_COLUMNS)
    for run in runs:
        env = run.get("environment") or {}
        for case in run.get("cases") or []:
            cfg = case.get("config") or {}
            sess = case.get("sessionInfo") or {}
            hello = sess.get("hello") or {}
            net = case.get("network") or {}
            samples = case.get("samples") or {}
            rows_written = 0
            for mname, mlist in samples.items():
                if not isinstance(mlist, list):
                    continue
                for s in mlist:
                    if not isinstance(s, dict):
                        continue
                    writer.writerow([
                        _fmt(run.get("id")), _fmt(run.get("createdAt")), _fmt(run.get("status")),
                        _fmt(run.get("label")), _fmt(run.get("envPreset")), _fmt(run.get("gameId")), _fmt(run.get("uiBuildStamp")),
                        _fmt(case.get("scenarioLabel")), _fmt(case.get("caseId")), _fmt(case.get("caseKey")), _fmt(case.get("status")),
                        _fmt(cfg.get("resolution")), _fmt(cfg.get("renderMode")), _fmt(cfg.get("gameFps")), _fmt(cfg.get("bitrateMbps")),
                        _fmt(hello.get("glRenderer")), _fmt(hello.get("encoder")), _fmt(hello.get("captureMode")),
                        mname, _fmt(s.get("metricKind") or (case.get("metrics") or {}).get(mname, {}).get("metricKind")),
                        _fmt(s.get("seq")), _fmt(bool(s.get("warmup"))), _fmt(bool(s.get("ok"))),
                        _fmt(bool(s.get("timedOut") or (not s.get("ok") and not s.get("interrupted") and not s.get("warmup")))),
                        _fmt(bool(s.get("interrupted"))),
                        _fmt(s.get("ms")), _fmt(s.get("wsAckMs")), _fmt(s.get("serverDrawMs")), _fmt(net.get("iceRttMedianMs")),
                    ])
                    rows_written += 1
            if rows_written == 0:
                writer.writerow([
                    _fmt(run.get("id")), _fmt(run.get("createdAt")), _fmt(run.get("status")),
                    _fmt(run.get("label")), _fmt(run.get("envPreset")), _fmt(run.get("gameId")), _fmt(run.get("uiBuildStamp")),
                    _fmt(case.get("scenarioLabel")), _fmt(case.get("caseId")), _fmt(case.get("caseKey")), _fmt(case.get("status")),
                    _fmt(cfg.get("resolution")), _fmt(cfg.get("renderMode")), _fmt(cfg.get("gameFps")), _fmt(cfg.get("bitrateMbps")),
                    _fmt(hello.get("glRenderer")), _fmt(hello.get("encoder")), _fmt(hello.get("captureMode")),
                    "", "", "", "", "", "", "", "", "", "", "",
                ])
    return buf.getvalue()
