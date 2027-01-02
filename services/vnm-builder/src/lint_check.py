"""Target-SDK `lint` preflight (Layer 2).

Runs synchronously per HTTP request (not via the serial build jobRunner queue),
bounded by a timeout, in a disposable overlay with isolated saves. Ren'Py lint
exits 0 even when it reports issues, so the written report is parsed for findings.
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
import re
import shutil
import signal
import tempfile
import time

from builder import _HEADLESS_ENV, owned_file_work
from preflight import prepare_preflight_overlay
from sdk_manager import SDKNotCachedError, detect_renpy_version, release_version

_STATISTICS_RE = re.compile(r"^\s*Statistics:\s*$", re.MULTILINE)
_MAX_REPORT_BYTES = 32 * 1024 * 1024
_REPORT_TAIL_BYTES = 64 * 1024
_MAX_LOG_TAIL_BYTES = 32 * 1024


def parse_lint_report(text: str) -> dict:
    """Split a Ren'Py lint report into issue blocks, statistics, and boilerplate."""
    stats_match = _STATISTICS_RE.search(text)
    if stats_match:
        body = text[:stats_match.start()]
        after = text[stats_match.end():]
    else:
        body = text
        after = ""

    # Drop leading header block ("... lint report, generated at: ...") only.
    raw_blocks = [block.strip() for block in re.split(r"\r?\n[ \t]*\r?\n", body) if block.strip()]
    if raw_blocks and len(raw_blocks[0].splitlines()) == 1 and "lint report" in raw_blocks[0].lower():
        raw_blocks = raw_blocks[1:]
    blocks = raw_blocks

    # Statistics section ends at boilerplate ("Remember to set config.developer" etc.).
    stats_lines: list[str] = []
    for line in after.splitlines():
        stripped = line.strip()
        if stripped.startswith("Remember to ") or stripped.startswith("Lint is not a substitute"):
            break
        if stripped:
            stats_lines.append(stripped)
    stats_excerpt = "\n".join(stats_lines)[:1000]
    header = body.splitlines()[0].lstrip("\ufeff").strip() if body.splitlines() else ""
    return {
        "issueCount": len(blocks),
        "issues": blocks,
        "statistics": stats_excerpt,
        "reportHeader": header,
    }


def _read_text_bounded(path: Path, max_bytes: int, tail: bool = False) -> str:
    try:
        size = path.stat().st_size
        with path.open("rb") as handle:
            if tail and size > max_bytes:
                handle.seek(-max_bytes, os.SEEK_END)
            data = handle.read(max_bytes)
        return data.decode("utf-8", errors="replace")
    except OSError:
        return ""


def kill_process_group(proc: asyncio.subprocess.Process) -> None:
    try:
        if proc.returncode is None and proc.pid:
            os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        try:
            if proc.returncode is None:
                proc.kill()
        except (ProcessLookupError, OSError):
            pass


async def run_target_sdk_lint(
    builder,
    job_id: str,
    game_path: str,
    sdk_target: str | None = None,
    timeout_seconds: int = 180,
    patches: list | None = None,
    game_id: str | None = None,
    lane_override: str | None = None,
) -> dict:
    started = time.monotonic()
    from lanes import lane_scan_target_override
    scan_override, _build_lane = lane_scan_target_override(game_path, sdk_target, explicit_lane=lane_override)
    status = builder.game_sdk_status(game_path, scan_override)
    target_release = status.get("targetRelease") or status.get("release") or sdk_target
    engine_version = status.get("gameVersion")
    default_release = release_version(builder.sdk_version)
    if target_release == default_release or not target_release:
        sdk_path = Path(builder.sdk_path)
        sdk_version = builder.sdk_version
    else:
        sdk_path = builder.sdk_manager.cached(target_release)
        if sdk_path is None:
            raise SDKNotCachedError(
                f"Ren'Py SDK {target_release} is not cached. Prepare it before running lint."
            )
        sdk_version = detect_renpy_version(sdk_path) or target_release

    work_dir = Path(tempfile.mkdtemp(prefix=f"vnm-lint-{job_id}-"))
    log_path = work_dir / "lint.log"
    report_path = work_dir / "lint-report.txt"
    saves_dir = work_dir / "saves"
    saves_dir.mkdir(parents=True, exist_ok=True)
    log_handle = log_path.open("wb")
    proc: asyncio.subprocess.Process | None = None

    try:
        overlay = await owned_file_work(
            prepare_preflight_overlay, builder, game_path, work_dir, patches, game_id
        )
        renpy_sh = sdk_path / "renpy.sh"
        cmd = [
            str(renpy_sh),
            "--savedir",
            str(saves_dir),
            str(overlay),
            "lint",
            str(report_path),
        ]
        env = {
            **os.environ,
            **_HEADLESS_ENV,
            "HOME": str(work_dir),
        }
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            cwd=str(sdk_path),
            env=env,
            stdout=log_handle,
            stderr=asyncio.subprocess.STDOUT,
            start_new_session=True,
        )
        builder.active_lints[job_id] = proc
        try:
            exit_code = await asyncio.wait_for(proc.wait(), timeout=timeout_seconds)
            timed_out = False
        except asyncio.TimeoutError:
            kill_process_group(proc)
            await proc.wait()
            exit_code = None
            timed_out = True
        except asyncio.CancelledError:
            kill_process_group(proc)
            await proc.wait()
            raise

        log_handle.flush()
        report_text = _read_text_bounded(report_path, _MAX_REPORT_BYTES)
        log_tail = _read_text_bounded(log_path, _MAX_LOG_TAIL_BYTES, tail=True)
        duration_ms = round((time.monotonic() - started) * 1000)

        if timed_out:
            return {
                "status": "timeout",
                "exitCode": None,
                "durationMs": duration_ms,
                "targetRelease": target_release,
                "sdkVersion": sdk_version,
                "engineVersion": engine_version,
                "logTail": log_tail,
                "message": f"Ren'Py lint exceeded the {timeout_seconds}s timeout and was terminated.",
            }
        if exit_code != 0:
            return {
                "status": "error",
                "exitCode": exit_code,
                "durationMs": duration_ms,
                "targetRelease": target_release,
                "sdkVersion": sdk_version,
                "engineVersion": engine_version,
                "logTail": log_tail,
                "message": f"Ren'Py lint exited with code {exit_code} (script or engine error).",
            }

        report_truncated = report_path.stat().st_size > _MAX_REPORT_BYTES if report_path.is_file() else False
        if report_truncated:
            report_text += "\n\n" + _read_text_bounded(report_path, _REPORT_TAIL_BYTES, tail=True)
        parsed = parse_lint_report(report_text)
        samples = parsed["issues"][:100]
        return {
            "status": "completed",
            "exitCode": 0,
            "durationMs": duration_ms,
            "targetRelease": target_release,
            "sdkVersion": sdk_version,
            "engineVersion": engine_version,
            "issueCount": parsed["issueCount"],
            "issues": samples,
            "issuesTruncated": parsed["issueCount"] > len(samples) or report_truncated,
            "statistics": parsed["statistics"],
            "reportHeader": parsed["reportHeader"],
            "logTail": log_tail[-4000:],
        }
    except Exception as exc:
        if proc is not None and proc.returncode is None:
            kill_process_group(proc)
            await proc.wait()
        log_handle.flush()
        return {
            "status": "error",
            "exitCode": proc.returncode if proc is not None else None,
            "durationMs": round((time.monotonic() - started) * 1000),
            "targetRelease": target_release,
            "sdkVersion": sdk_version,
            "engineVersion": engine_version,
            "logTail": _read_text_bounded(log_path, _MAX_LOG_TAIL_BYTES, tail=True),
            "message": str(exc),
        }
    finally:
        log_handle.close()
        active_lints = getattr(builder, "active_lints", None)
        if isinstance(active_lints, dict):
            active_lints.pop(job_id, None)
        shutil.rmtree(work_dir, ignore_errors=True)
