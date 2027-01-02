"""Static pre-publish web compatibility scan (Layer 1 preflight).

Read-only against imported game files and uploaded patch packages. Never executes
game Python code. Enabled patches and .rpa archive members are included so counts
and script checks reflect what a web build actually packages.
"""

from __future__ import annotations

from collections import defaultdict
import hashlib
import io
import os
from pathlib import Path
import re
import shutil
import struct
import tempfile
import time
import zlib

from unrpa import UnRPA

from build_storage import create_source_overlay
from patches import apply_patches, relative_path
from progressive import DEFAULT_PROGRESSIVE_RULES, filters_match, parse_progressive_rules
from rpyc_ast import (
    MAX_RPYC_FILE_BYTES,
    collect_rpyc_samples,
    game_engine_too_new_reason,
    summarize_rpyc_collection,
)
from sdk_manager import release_version

MAX_SCRIPTS = 20_000
MAX_SCRIPT_BYTES = 8 * 1024 * 1024
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
VIDEO_EXTENSIONS = {".ogv", ".webm", ".mp4", ".mkv", ".avi"}
NATIVE_PLUGIN_EXTENSIONS = {".pyd", ".dll", ".so"}
SCRIPT_EXTENSIONS = {".rpy", ".rpyc"}
MAX_ISSUE_EXAMPLES = 25

_HOOK_ASSIGN_RES = (
    re.compile(rb"renpy\.(?:character|display|exports|ui|audio|loader)\.[A-Za-z_]\w*\s*=(?!=)"),
    re.compile(rb"setattr\(\s*renpy\.(?:character|display|exports|ui|audio|loader)\b"),
    re.compile(rb"(?:BaseChar|ADVCharacter|ADVCharacter\w*)\.[A-Za-z_]\w*\s*="),
)
_MOVIE_API_RE = re.compile(rb"\bMovie\s*\(|\bmovie_cutscene\b")
_CTYPES_RE = re.compile(rb"\bctypes\b")
_SUBPROCESS_RE = re.compile(rb"\bsubprocess\b|\bos\.system\s*\(|\bos\.popen\s*\(")
_SOCKET_RE = re.compile(rb"\bsocket\.socket\s*\(")
_THREAD_RE = re.compile(rb"\bthreading\.Thread\b|\b_thread\.start_new_thread\b")
_VALID_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


def rpyc_string_bytes(raw: bytes) -> bytes:
    """Concatenate decompressed string/AST payload blocks from a .rpyc file."""
    if not raw.startswith(b"RENPY RPC2"):
        return raw
    out = bytearray()
    pos = 10
    size = len(raw)
    while pos + 12 <= size:
        _slot, offset, length = struct.unpack("<III", raw[pos:pos + 12])
        pos += 12
        if _slot == 0 and offset == 0 and length == 0:
            break
        if length <= 0 or offset + length > size:
            continue
        try:
            out.extend(zlib.decompress(raw[offset:offset + length]))
        except zlib.error:
            continue
    return bytes(out)


def _looks_like_hook(data: bytes) -> bool:
    for pattern in _HOOK_ASSIGN_RES:
        if pattern.search(data):
            return True
    # Compiled .rpyc files do not preserve assignment '=' tokens in co_names,
    # so also match characteristic character-pipeline override tokens together.
    if b"__call__" in data and (b"mark_speaker" in data or b"replacement_method" in data):
        return True
    if (b"BaseChar" in data or b"ADVCharacter" in data) and b"do_display" in data and (
        b"__call__" in data or b"replacement_method" in data
    ):
        return True
    return b"renpy.character" in data and b"do_display" in data and b"__call__" in data


def _extension(path: str) -> str:
    name = path.rsplit("/", 1)[-1]
    if "." not in name:
        return ""
    return "." + name.rsplit(".", 1)[1].lower()


def _safe_gb(num_bytes: int) -> str:
    return f"{num_bytes / (1024 ** 3):.2f} GB"


def _read_rpa_script_entries(rpa_path: Path, wanted: dict[str, str]) -> dict[str, bytes]:
    """Read selected script entries from one RPA into memory, decrypted."""
    results: dict[str, bytes] = {}
    if not wanted:
        return results
    reader = UnRPA(str(rpa_path), verbosity=100, path=tempfile.gettempdir())
    with rpa_path.open("rb") as handle:
        version = reader.detect_version()
        index = reader.get_index(handle, version)
        items = list(index.items())
        total = len(items)
        for number, (archive_name, data) in enumerate(items):
            clean = archive_name.replace("\\", "/")
            project_path = clean if clean.startswith("game/") else f"game/{clean}"
            if project_path not in wanted:
                continue
            view = reader.extract_file(archive_name, data, number, total, handle)
            buffer = io.BytesIO()
            version.postprocess(view, buffer)
            raw = buffer.getvalue()
            if len(raw) <= MAX_SCRIPT_BYTES:
                results[project_path] = raw
    return results


_WEB_VIDEO_EXTERNALIZATION = re.compile(r"remote_files\[.*?\]\s*=\s*['\"]video\s+-['\"]")


def _read_rpy_cache_signature(renpy_dir: Path | None) -> tuple[str | None, int | None]:
    """Statically read Ren'Py's .rpyc cache salt and script_version (never executes SDK code).

    Mirrors script.py `md5(rpy_bytes + RPYC_MAGIC)` trailing-digest comparison and
    `data["version"] != script_version` AST check. Returns (magic_str, script_ver)
    with None for any component not found in plain text files.
    """
    if renpy_dir is None:
        return None, None
    magic: str | None = None
    script_ver: int | None = None
    script_py = renpy_dir / "script.py"
    try:
        if script_py.is_file() and script_py.stat().st_size < 2_000_000:
            m = re.search(r"RPYC_MAGIC\s*=\s*b?(['\"])([^'\"]+)\1", script_py.read_text(encoding="utf-8", errors="ignore"))
            if m:
                magic = m.group(2)
    except OSError:
        pass
    for rel in ("__init__.py", "versions.py"):
        f = renpy_dir / rel
        try:
            if f.is_file() and f.stat().st_size < 2_000_000:
                m = re.search(r"\bscript_version\s*=\s*(\d+)", f.read_text(encoding="utf-8", errors="ignore"))
                if m:
                    script_ver = int(m.group(1))
                    break
        except OSError:
            continue
    return magic, script_ver


def web_packaging_externalizes_videos(sdk_path: Path | None, target_release: str | None) -> bool:
    """Return True when this SDK's web packager externalizes videos instead of stripping them.

    Distinct from supports_web_build_command(): Ren'Py 7.6.x registers no native
    `web_build` CLI command (VNoctis bridges it via its build_web() adapter), yet
    7.6.x's build_web()/ProgressiveFilter copies videos to destination and lists
    them as `'video -'` entries in game/renpyweb_remote_files.txt for browser
    <video> streaming. Legacy video-stripping packaging is < 7.6 (e.g. 7.4.x).
    """
    if sdk_path is not None:
        script = Path(sdk_path) / "launcher" / "game" / "web.rpy"
        try:
            text = script.read_text(encoding="utf-8", errors="replace")
        except OSError:
            text = None
        if text is not None:
            return bool(_WEB_VIDEO_EXTERNALIZATION.search(text))
    match = re.match(r"^(\d+)\.(\d+)", target_release or "")
    return bool(match and (int(match.group(1)), int(match.group(2))) >= (7, 6))


def scan_game_preflight(
    builder,
    game_path: str,
    target_override: str | None = None,
    patches: list | None = None,
    game_id: str | None = None,
    lane_override: str | None = None,
    host_override: str | None = None,
    *,
    legacy_image_lookup: str | None = None,
    compress_assets: bool = True,
    build_recipe: dict | None = None,
    recipe_hash: str | None = None,
) -> dict:
    from config_profile import normalize_image_lookup_mode
    lookup_mode = normalize_image_lookup_mode(legacy_image_lookup)
    started = time.monotonic()
    root = Path(game_path).resolve()
    game_dir = root / "game"

    # Virtual project file map (loose files override archive members; patches override both).
    # value = (size, source_kind, reference)
    files: dict[str, tuple[int, str, object]] = {}
    archive_count = 0
    archive_errors: list[str] = []
    rpa_scripts: dict[Path, dict[str, str]] = defaultdict(dict)

    for dirpath, _dirnames, filenames in os.walk(game_dir):
        for name in filenames:
            full = Path(dirpath) / name
            rel = full.relative_to(root).as_posix()
            try:
                size = full.stat().st_size
            except OSError:
                continue
            ext = _extension(name)
            if ext == ".rpa":
                archive_count += 1
                try:
                    reader = UnRPA(str(full), verbosity=100, path=tempfile.gettempdir())
                    with full.open("rb") as handle:
                        version = reader.detect_version()
                        index = reader.get_index(handle, version)
                        for archive_name, data in index.items():
                            clean = archive_name.replace("\\", "/")
                            if not clean.startswith("game/"):
                                clean = f"game/{clean}"
                            try:
                                _offset, length, _prefix = next(iter(data))
                                entry_size = length + len(_prefix or b"")
                            except Exception:
                                entry_size = 0
                            files[clean] = (entry_size, "rpa", (full, archive_name))
                            if _extension(clean) in SCRIPT_EXTENSIONS and entry_size <= MAX_SCRIPT_BYTES:
                                rpa_scripts[full][clean] = archive_name
                except Exception as exc:  # Corrupt/unusual RPA should not sink whole preflight.
                    archive_errors.append(f"{full.name}: {type(exc).__name__}")
            elif rel not in files:
                files[rel] = (size, "loose", full)

    # Overlay enabled patches in memory, verifying checksums exactly like the build does.
    patch_errors: list[str] = []
    applied_patches: list[str] = []
    if patches:
        if not game_id or not re.fullmatch(r"[a-f0-9]{32}", game_id):
            patch_errors.append("A valid gameId is required to apply enabled patches.")
        else:
            patch_root = getattr(builder, "patch_storage_path", Path(builder.web_builds_path) / ".vnm-patches") / game_id
            for patch in patches:
                patch_id = str(patch.get("id", ""))
                label = patch.get("name") or patch_id
                if not re.fullmatch(r"[a-f0-9-]{36}", patch_id):
                    patch_errors.append(f"Patch '{label}' has an invalid package ID.")
                    continue
                package = (patch_root / patch_id / "files").resolve()
                ok = True
                for item in patch.get("files") or []:
                    try:
                        source_rel = relative_path(item["source"])
                        dest_rel = relative_path(item["path"])
                    except (KeyError, ValueError):
                        patch_errors.append(f"Patch '{label}' contains an invalid file path.")
                        ok = False
                        break
                    if not dest_rel.startswith("game/"):
                        continue
                    source = (package / source_rel).resolve()
                    try:
                        if source.is_symlink() or not source.is_relative_to(package):
                            raise ValueError("unsafe path")
                        raw = source.read_bytes()
                        if len(raw) != item.get("size"):
                            raise ValueError("size changed")
                        if hashlib.sha256(raw).hexdigest() != item.get("hash"):
                            raise ValueError("checksum changed")
                    except (OSError, ValueError):
                        patch_errors.append(
                            f"Patch '{label}' file '{source_rel}' is missing or changed on disk; "
                            "build validation will fail until it is re-uploaded or disabled."
                        )
                        ok = False
                        continue
                    files[dest_rel] = (len(raw), "bytes", raw)
                    ext = _extension(dest_rel)
                    sibling_ext = ext[:-1] if ext in (".rpyc", ".rpymc") else (ext + "c" if ext == ".rpy" else None)
                    if sibling_ext:
                        sibling = dest_rel[:-len(ext)] + sibling_ext
                        if sibling in files and files[sibling][1] != "bytes":
                            # apply_patches removes the opposite script format in the overlay.
                            files.pop(sibling, None)
                if ok:
                    applied_patches.append(label)

    # Read RPA scripts grouped by archive so each archive is opened once.
    script_payloads: dict[str, bytes] = {}
    rpa_bytes_total = 0
    for rpa_path, wanted in sorted(rpa_scripts.items(), key=lambda pair: str(pair[0])):
        try:
            loaded = _read_rpa_script_entries(rpa_path, wanted)
            for project_path, raw in loaded.items():
                script_payloads[project_path] = raw
                rpa_bytes_total += len(raw)
        except Exception as exc:
            archive_errors.append(f"{rpa_path.name}: {type(exc).__name__}")

    # Build deduplicated script list (.rpy preferred over sibling .rpyc).
    script_candidates: dict[str, tuple[int, str, object]] = {}
    for path, meta in files.items():
        ext = _extension(path)
        if ext not in SCRIPT_EXTENSIONS:
            continue
        stem = path[:-len(ext)]
        existing = script_candidates.get(stem)
        existing_path = existing[1] if existing else None
        if existing_path is not None and existing_path.lower().endswith(".rpy"):
            continue
        script_candidates[stem] = (meta[0], path, meta)

    ordered_scripts = sorted(script_candidates.values(), key=lambda entry: entry[1])
    scan_truncated = len(ordered_scripts) > MAX_SCRIPTS
    ordered_scripts = ordered_scripts[:MAX_SCRIPTS]

    native_plugins: list[str] = []
    native_plugin_bytes = 0
    videos: list[tuple[str, int]] = []
    live2d_models = 0
    image_count = 0
    image_bytes = 0
    externalized_images = 0
    externalized_image_bytes = 0

    progressive_path = root / "progressive_download.txt"
    if progressive_path.is_file():
        rules_text = progressive_path.read_text(encoding="utf-8", errors="replace")
        rules_source = "existing"
    else:
        rules_text = DEFAULT_PROGRESSIVE_RULES
        rules_source = "builder-default"
    rules, invalid_rule_count = parse_progressive_rules(rules_text)

    for path, (size, kind, ref) in files.items():
        ext = _extension(path)
        if ext in NATIVE_PLUGIN_EXTENSIONS:
            native_plugins.append(path)
            native_plugin_bytes += size
        elif ext in VIDEO_EXTENSIONS:
            videos.append((path, size))
        elif path.lower().endswith(".model3.json"):
            live2d_models += 1
        if ext in IMAGE_EXTENSIONS:
            image_count += 1
            image_bytes += size
            if filters_match(rules, path, "image"):
                externalized_images += 1
                externalized_image_bytes += size

    hook_files: list[str] = []
    monkeypatch_rpy: dict[str, str] = {}
    monkeypatch_py: dict[str, str] = {}
    rpa_py_wanted: dict[Path, dict[str, str]] = defaultdict(dict)
    movie_api_files: list[str] = []
    ctypes_files: list[str] = []
    subprocess_files: list[str] = []
    socket_files: list[str] = []
    thread_files: list[str] = []

    for size, path, meta in ordered_scripts:
        kind, ref = meta[1], meta[2]
        raw = script_payloads.get(path)
        if raw is None:
            if kind == "bytes":
                raw = ref  # type: ignore[assignment]
            elif kind == "loose":
                try:
                    raw = Path(ref).read_bytes()  # type: ignore[arg-type]
                except OSError:
                    continue
            else:
                continue
        if len(raw) > MAX_SCRIPT_BYTES:
            continue
        ext = _extension(path)
        if ext == ".rpy":
            monkeypatch_rpy[path] = raw.decode("utf-8", errors="replace")
        data = raw if ext == ".rpy" else rpyc_string_bytes(raw)
        if _looks_like_hook(data):
            hook_files.append(path)
        if _MOVIE_API_RE.search(data):
            movie_api_files.append(path)
        if _CTYPES_RE.search(data):
            ctypes_files.append(path)
        if _SUBPROCESS_RE.search(data):
            subprocess_files.append(path)
        if _SOCKET_RE.search(data):
            socket_files.append(path)
        if _THREAD_RE.search(data):
            thread_files.append(path)

    # Collect .py files under game/ (loose, patched, or inside .rpa archives) for AST screening.
    for path, (size, kind, ref) in sorted(files.items()):
        if _extension(path) != ".py" or size > MAX_SCRIPT_BYTES:
            continue
        try:
            if kind == "loose":
                monkeypatch_py[path] = Path(ref).read_bytes().decode("utf-8", errors="replace")
            elif kind == "bytes":
                monkeypatch_py[path] = ref.decode("utf-8", errors="replace")  # type: ignore[union-attr]
            elif kind == "rpa":
                rpa_path, archive_name = ref  # type: ignore[misc]
                rpa_py_wanted[rpa_path][path] = archive_name
        except OSError:
            continue
    for rpa_path, wanted in rpa_py_wanted.items():
        try:
            for project_path, raw in _read_rpa_script_entries(rpa_path, wanted).items():
                if project_path in wanted:
                    monkeypatch_py[project_path] = raw.decode("utf-8", errors="replace")
        except Exception:
            continue

    from monkeypatch_screen import screen_monkeypatches
    monkeypatch_screen_result = screen_monkeypatches(
        monkeypatch_rpy, monkeypatch_py, native_plugin_count=len(native_plugins),
    )

    # Policy target and target SDK web capabilities. In plugin lane mode resolve
    # (lane, host) together so preflight, Build Options, and the build itself scan
    # and compile with the same host SDK.
    from keyword_speaker import scan_keyword_speaker_usage
    from lanes import (
        FALLBACK_PY3_HOST_RELEASE,
        assert_coherent_web_flags,
        auto_py3_host_from_keyword_scan,
        env_flag,
        lane_host_release,
        lane_scan_target_override,
        py3_modern_host_release,
        resolve_lane_and_host,
    )
    kw_scan = scan_keyword_speaker_usage(monkeypatch_rpy)
    plugin_lane_mode = env_flag("WEB_PLUGIN_REGISTRY", False) or env_flag("WEB_TEMPLATE_SHELL_HOOKS", False)
    lane_resolution: dict | None = None

    if plugin_lane_mode:
        assert_coherent_web_flags()
        from sdk_manager import detect_renpy_version
        engine_for_lane = detect_renpy_version(str(root))
        default_py3_host = py3_modern_host_release()
        fallback_host = FALLBACK_PY3_HOST_RELEASE
        # Compute Auto host suggestion for py3-modern before final resolution.
        resolved_probe = resolve_lane_and_host(
            lane_override, engine_for_lane,
            lane_routing_enabled=env_flag("WEB_LANE_ROUTING", False),
            plugin_enabled=True,
        )
        default_host_for_lane = resolved_probe["hostRelease"]
        if resolved_probe["lane"] == "py3-modern":
            auto_host, _auto_source, auto_reason = auto_py3_host_from_keyword_scan(
                default_host=default_py3_host,
                keyword_speaker_count=kw_scan["keywordSpeakerCount"],
                game_version=engine_for_lane,
                fallback_host=fallback_host,
            )
        else:
            auto_host, auto_reason = default_host_for_lane, None
        resolved = resolve_lane_and_host(
            lane_override, engine_for_lane,
            host_override=host_override,
            lane_routing_enabled=env_flag("WEB_LANE_ROUTING", False),
            plugin_enabled=True,
            auto_host_release=auto_host,
        )
        scan_target_override = resolved["hostRelease"]
        build_lane = resolved["lane"]
        lane_resolution = {
            "lane": build_lane,
            "hostRelease": resolved["hostRelease"],
            "source": resolved["source"],
            "defaultPy3HostRelease": default_py3_host,
            "autoHostRelease": auto_host,
            "autoReason": auto_reason,
            "keywordSpeakerCount": kw_scan["keywordSpeakerCount"],
            "keywordSpeakerNames": kw_scan["names"],
        }
    else:
        scan_target_override, build_lane = lane_scan_target_override(str(root), target_override, explicit_lane=lane_override)

    try:
        status = builder.game_sdk_status(str(root), scan_target_override)
        target_release = scan_target_override or (status.get("targetRelease") or status.get("release"))
        policy = status.get("policy")
        game_version = status.get("gameVersion")
    except ValueError:
        target_release = scan_target_override or release_version(getattr(builder, "sdk_version", None))
        policy = "configured"
        game_version = None

    default_release = release_version(getattr(builder, "sdk_version", None))
    target_sdk_path: Path | None = None
    if target_release and target_release == default_release:
        candidate = Path(builder.sdk_path)
        target_sdk_path = candidate if candidate.is_dir() else None
    elif target_release:
        target_sdk_path = builder.sdk_manager.cached(target_release)

    legacy_web_packaging = not web_packaging_externalizes_videos(target_sdk_path, target_release)

    target_web_runtime = (
        (target_sdk_path / "lib" / "web" / "live2dcubismcore.js").is_file()
        if target_sdk_path is not None else None
    )
    default_web_support = bool(builder.sdk_manager.live2d_support_status().get("web"))
    web_support_available = bool(target_web_runtime or default_web_support)

    stripped_video_count = len(videos) if legacy_web_packaging else 0
    stripped_video_bytes = sum(size for _, size in videos) if legacy_web_packaging else 0
    video_bytes = sum(size for _, size in videos)

    linux_runtime_dir = (root / "lib" / "linux-x86_64").is_dir()
    launch_scripts = sorted(p.name for p in root.glob("*.sh") if p.is_file())
    windows_only_plugins = sum(1 for p in native_plugins if p.lower().endswith((".dll", ".pyd")))

    findings: list[dict] = []
    risk_level = "low"

    def raise_risk(level: str) -> None:
        nonlocal risk_level
        order = {"low": 0, "moderate": 1, "high": 2, "incompatible": 3}
        if order[level] > order[risk_level]:
            risk_level = level

    # Non-executing .rpyc AST/pickle fingerprint + deterministic host compatibility.
    all_rpyc_keys = {p for p in files if _extension(p) == ".rpyc"}
    raw_rpyc_items: list[tuple[str, bytes]] = []
    for path in sorted(all_rpyc_keys):
        size, kind, ref = files[path]
        if size <= 0 or size > MAX_RPYC_FILE_BYTES:
            continue
        raw = None
        try:
            if kind == "bytes":
                raw = ref  # type: ignore[assignment]
            elif kind == "loose":
                raw = Path(ref).read_bytes()  # type: ignore[arg-type]
            else:
                raw = script_payloads.get(path)
        except OSError:
            raw = None
        if raw is not None and len(raw) <= MAX_RPYC_FILE_BYTES:
            raw_rpyc_items.append((path, raw))
    rpyc_samples = collect_rpyc_samples(raw_rpyc_items)
    rpyc_summary = summarize_rpyc_collection(
        rpyc_samples, all_rpyc_keys, set(files.keys()), target_release, build_lane,
    )
    build_block_reasons: list[str] = []
    engine_block_reason = game_engine_too_new_reason(game_version, target_release, build_lane)
    if engine_block_reason:
        build_block_reasons.append(engine_block_reason)
        raise_risk("incompatible")
        findings.append({
            "level": "incompatible",
            "code": "py3-host-below-game-engine",
            "title": "Game engine is newer than the supported py3-modern build host",
            "detail": engine_block_reason,
        })
    if rpyc_summary.get("hostCompatible") is False:
        rpyc_reason = (
            f"Existing .rpyc scripts cannot be loaded by build host SDK {target_release}: "
            + "; ".join(rpyc_summary.get("reasons") or [])
        )
        build_block_reasons.append(rpyc_reason)
        raise_risk("incompatible")
        findings.append({
            "level": "incompatible",
            "code": "rpyc-ast-host-incompatible",
            "title": f"Existing .rpyc scripts are incompatible with build host SDK {target_release or '—'}",
            "detail": rpyc_reason,
        })

    setdefault_count = int((rpyc_summary.get("py2LegacySymbols") or {}).get("setdefaultencoding") or 0)
    if build_lane == "py3-modern" and setdefault_count > 0:
        legacy_files = rpyc_summary.get("py2LegacySymbolFiles") or []
        file_note = f" (examples: {', '.join(legacy_files[:3])})" if legacy_files else ""
        findings.append({
            "level": "low",
            "code": "py2-setdefaultencoding-in-rpyc",
            "title": "Compiled scripts reference sys.setdefaultencoding (Python 2-only stdlib)",
            "detail": (
                f"{setdefault_count} .rpyc script reference(s) mention `setdefaultencoding`{file_note}, "
                "a Python 2-only function removed in Python 3. Text `.rpy` heuristics miss this when only "
                "compiled scripts are shipped. The `py3_stdlib_compat` plugin automatically installs a no-op "
                "shim at init -999 on py3-modern (Python 3's default encoding is already fixed to UTF-8)."
            ),
        })

    # Cross-version source re-parse: Ren'Py only skips parsing .rpy when the host's
    # RPYC_MAGIC + script_version still match the existing .rpyc digest and AST version.
    # Salt stays unchanged across some releases (e.g. 8.4.2 and 8.5.2 both use
    # "_2025-07-06"), so compare the actual salts statically when available and fall
    # back to release-string comparison when the game's bundled salt is unreadable.
    game_release = release_version(game_version) if game_version else None
    rpy_source_count = sum(1 for key in files if _extension(key) == ".rpy")
    paired_rpyc_count = int(rpyc_summary.get("rpycCount") or 0) - int(rpyc_summary.get("compiledOnlyCount") or 0)
    rpyc_summary["rpySourceCount"] = rpy_source_count
    game_magic, game_script_ver = _read_rpy_cache_signature(root / "renpy")
    host_magic, host_script_ver = _read_rpy_cache_signature(
        (target_sdk_path / "renpy") if target_sdk_path is not None else None
    )
    salt_known = game_magic is not None and host_magic is not None
    if salt_known:
        salt_differs = (game_magic != host_magic) or (
            game_script_ver is not None
            and host_script_ver is not None
            and game_script_ver != host_script_ver
        )
    else:
        salt_differs = bool(game_release and target_release and game_release != target_release)
    rpyc_summary["reparseSaltMatch"] = (not salt_differs) if salt_known else None
    if salt_differs and rpy_source_count > 0:
        raise_risk("moderate")
        reason_phrase = (
            f"the build host's .rpyc cache salt (RPYC_MAGIC / script_version) differs from the game's"
            if salt_known
            else "the target release differs from the game's engine release"
        )
        findings.append({
            "level": "moderate",
            "code": "cross-version-rpy-source-reparse",
            "title": f"Scripts will be recompiled from .rpy source by SDK {target_release} (game engine {game_version})",
            "detail": (
                f"{rpy_source_count} .rpy source file(s) ({paired_rpyc_count} paired with .rpyc) will be parsed "
                f"with build host SDK {target_release}'s parser rules instead of reusing existing .rpyc files, because {reason_phrase}. "
                "Many cross-version recompiles succeed, but stricter host expression/syntax rules can reject "
                "legacy .rpy constructs that the game's original engine accepted. Non-blocking."
            ),
        })

    if lane_resolution and build_lane == "py3-modern" and kw_scan["keywordSpeakerCount"] > 0:
        names_str = ", ".join(f"'{n}'" for n in kw_scan["names"])
        src = lane_resolution["source"]
        if src == "preflight-auto":
            findings.append({
                "level": "low",
                "code": "keyword-speaker-auto-host",
                "title": f"Auto selected host SDK {target_release} for Python-keyword speaker names",
                "detail": lane_resolution.get("autoReason") or (
                    f"Keyword speaker names ({names_str}) appear in {kw_scan['keywordSpeakerCount']} say line(s); "
                    f"using host SDK {target_release}."
                ),
            })
        elif src == "override":
            if target_release != default_py3_host:
                findings.append({
                    "level": "low",
                    "code": "keyword-speaker-host-override",
                    "title": f"Keyword speaker names ({names_str}) — using host SDK {target_release} (manual override)",
                    "detail": (
                        f"{kw_scan['keywordSpeakerCount']} say line(s) use a Python-keyword character name. "
                        f"Manual override selected host SDK {target_release} instead of default host {default_py3_host}; "
                        "8.6.x strict speaker precompile rejects Python keywords as expressions while 8.5.2 parses them."
                    ),
                })
            else:
                raise_risk("moderate")
                findings.append({
                    "level": "moderate",
                    "code": "keyword-speaker-strict-host-risk",
                    "title": f"Python-keyword speaker names ({names_str}) may fail strict host SDK {target_release}",
                    "detail": (
                        f"{kw_scan['keywordSpeakerCount']} say line(s) name a character with a Python keyword "
                        f"({names_str}). Ren'Py {target_release} strict speaker precompilation compiles the speaker "
                        "name as a Python expression and rejects keywords with SyntaxError, even though runtime "
                        "speaker lookup uses the store dictionary. Select host SDK 8.5.2 (or Auto) to avoid this. "
                        "Non-blocking."
                    ),
                })
        else:
            raise_risk("moderate")
            findings.append({
                "level": "moderate",
                "code": "keyword-speaker-strict-host-risk",
                "title": f"Python-keyword speaker names ({names_str}) may fail host SDK {target_release}",
                "detail": (
                    f"{kw_scan['keywordSpeakerCount']} say line(s) use Python-keyword speaker names ({names_str}). "
                    f"Auto could not select the 8.5.2 fallback host; consider overriding host SDK to 8.5.2 in Build Options."
                ),
            })

    if native_plugins:
        risk_level = "incompatible"
        findings.append({
            "level": "incompatible",
            "code": "native-plugins",
            "title": f"{len(native_plugins)} native code plugin(s) cannot run in a browser",
            "detail": (
                "Found .pyd/.dll/.so libraries inside game/ (for example "
                f"{native_plugins[0]}). WebAssembly builds cannot load native extensions."
            ),
        })

    if legacy_web_packaging and videos:
        uses_movie = len(movie_api_files) > 0
        level = "high" if uses_movie or len(videos) >= 20 else "moderate"
        raise_risk(level)
        findings.append({
            "level": level,
            "code": "legacy-video-stripped",
            "title": f"{len(videos)} video file(s) ({_safe_gb(video_bytes)}) are stripped by legacy web packaging",
            "detail": (
                f"The target SDK ({target_release}) uses the legacy RenPyWeb packager, which omits "
                f"video files from the web package ({stripped_video_count} files, {_safe_gb(stripped_video_bytes)}). "
                + (
                    f"Scripts reference Ren'Py movie playback in {len(movie_api_files)} file(s) "
                    f"(e.g. {movie_api_files[0]}), so video scenes will fail or skip unexpectedly. "
                    if uses_movie else ""
                )
                + "Ren'Py 7.4 web cannot play these bundled videos."
            ),
        })
    elif not legacy_web_packaging and videos:
        if build_lane == "py2-pyapp":
            findings.append({
                "level": "low",
                "code": "movie-playback-unverified",
                "title": f"{len(videos)} video file(s) ({_safe_gb(video_bytes)}) externalized for browser streaming",
                "detail": (
                    f"Lane host SDK {target_release} excludes videos from game.zip and copies them alongside it; "
                    "on py2-pyapp the browser streams them with its native <video> element (online play only). "
                    "Playwright probes video playback after build; unusual codecs or encodes can still fail browser decode."
                ),
            })
        elif movie_api_files:
            findings.append({
                "level": "low",
                "code": "movie-playback-unverified",
                "title": f"Scripts reference movie playback in {len(movie_api_files)} file(s)",
                "detail": "Videos are externalized rather than bundled in game.zip; browser video codec support varies, so verify video scenes in a browser after building.",
            })

    # In-memory overlay parity modeling: apply the same pre-parse normalizer used
    # by plugin-mode builds to .rpy text for the static lookups below, and model the
    # `search_prefixes` config-profile decision (with build's exact collision guard).
    from script_normalizer import discover_speakers_from_texts, normalize_script_text
    from static_lookup import (
        analyze_movie_literals,
        build_host_symbol_index,
        cross_check_renpy_symbols,
        extract_movie_play_literals,
        extract_script_search_prefixes,
    )
    from config_profile import evaluate_search_prefixes

    analysis_rpy: dict[str, str] = dict(monkeypatch_rpy)
    norm_rewrite_count = 0
    norm_file_count = 0
    if plugin_lane_mode:
        speakers = discover_speakers_from_texts(monkeypatch_rpy)
        for rel_path, text in monkeypatch_rpy.items():
            res = normalize_script_text(text, speakers)
            analysis_rpy[rel_path] = res.text
            if res.rewrites:
                norm_rewrite_count += len(res.rewrites)
                norm_file_count += 1

    movie_literals = extract_movie_play_literals(analysis_rpy)
    sp_decision = evaluate_search_prefixes(
        root / "renpy" / "config.py",
        (target_sdk_path / "renpy" / "config.py") if target_sdk_path is not None else None,
        mode=lookup_mode,
        game_files=set(files.keys()),
        referenced_rel_paths=[m["value"] for m in movie_literals],
    )
    script_sp = extract_script_search_prefixes(analysis_rpy)
    modeled_prefixes = script_sp["prefixes"] if script_sp["prefixes"] is not None else sp_decision["effectivePrefixes"]
    search_prefixes_check = dict(sp_decision)
    search_prefixes_check["scriptOverrides"] = script_sp
    search_prefixes_check["modeledEffectivePrefixes"] = modeled_prefixes

    movie_path_check = analyze_movie_literals(movie_literals, modeled_prefixes, set(files.keys()))
    symbol_index = (
        build_host_symbol_index(target_sdk_path / "renpy")
        if target_sdk_path is not None and (target_sdk_path / "renpy").is_dir()
        else None
    )
    symbol_check = cross_check_renpy_symbols(analysis_rpy, symbol_index)

    if sp_decision["reason"] == "collision-skipped":
        raise_risk("moderate")
        examples = "; ".join(
            f"{c['rel']} ({c['hostMatch'] or 'none'} vs {c['candidateMatch'] or 'none'})"
            for c in sp_decision["collisions"][:3]
        )
        findings.append({
            "level": "moderate",
            "code": "search-prefixes-collision-skip",
            "title": f"Legacy image lookup fallback skipped: {sp_decision['collisionCount']} asset path collision(s)",
            "detail": (
                f"Applying the bundled engine's search_prefixes {sp_decision['candidatePrefixes']} instead of host "
                f"{sp_decision['hostPrefixes']} would shadow or hide existing files ({examples}). Auto mode left the host "
                "lookup prefixes unchanged to avoid loading the wrong asset. This fallback is automatic; forcing or "
                "disabling it requires an admin API override (legacyImageLookup = on or off). Non-blocking."
            ),
        })
    elif lookup_mode == "on" and sp_decision["collisionCount"] > 0:
        raise_risk("moderate")
        findings.append({
            "level": "moderate",
            "code": "search-prefixes-forced-collisions",
            "title": f"Image lookup override forced despite {sp_decision['collisionCount']} asset collision(s)",
            "detail": (
                "Image lookup override is On, so native search_prefixes were applied even though some asset names "
                f"resolve to different files under native prefixes ({sp_decision['collisionCount']} collision(s)). "
                "Verify asset resolution in Test Play."
            ),
        })
    if script_sp["prefixes"] is not None and script_sp["prefixes"] != sp_decision["effectivePrefixes"]:
        findings.append({
            "level": "low",
            "code": "search-prefixes-script-override",
            "title": "Game scripts explicitly assign config.search_prefixes",
            "detail": (
                f"Found literal config.search_prefixes assignment at {script_sp['origin']} ({script_sp['assignmentCount']} total). "
                f"Preflight modeled {modeled_prefixes} for Movie path resolution (script assignments at normal init run after "
                "the early compatibility shim). Dynamic/non-literal assignments are not simulated."
            ),
        })
    if movie_path_check["unresolvedCount"] > 0:
        raise_risk("moderate")
        ex = movie_path_check["unresolvedExamples"][:3]
        ex_text = "; ".join(f"{e['value']} ({e['file']}:{e['line']})" for e in ex)
        findings.append({
            "level": "moderate",
            "code": "unresolved-movie-literals",
            "title": f"{movie_path_check['unresolvedCount']} literal Movie path(s) did not resolve under modeled prefixes",
            "detail": (
                f"Of {movie_path_check['literalCount']} literal Movie/movie_cutscene path argument(s), "
                f"{movie_path_check['unresolvedCount']} could not be found under effective search_prefixes "
                f"{modeled_prefixes} in loose or .rpa files (examples: {ex_text}). Paths built dynamically at runtime "
                "or supplied by later plugins are outside static simulation; Playwright probes playback after build. Non-blocking."
            ),
        })
    if symbol_check["status"] == "checked" and symbol_check["missingSymbolCount"] > 0:
        sym_examples = ", ".join(
            f"{e['missingPrefix']} ({e['file']}:{e['line']})" for e in symbol_check["examples"][:4]
        )
        findings.append({
            "level": "low",
            "code": "renpy-host-symbol-missing",
            "title": f"{symbol_check['missingSymbolCount']} referenced renpy.* module symbol(s) not found in host SDK {target_release or ''}",
            "detail": (
                f"High-confidence static references that do not appear in build host SDK {target_release}'s parsed modules: "
                f"{sym_examples}. These often come from engine API moves between game and host releases and may fail at "
                "runtime only if that code path executes (or be bridged by compatibility plugins). Advisory, non-blocking."
            ),
        })

    if externalized_images >= 3000 and len(hook_files) >= 5:
        raise_risk("high")
        findings.append({
            "level": "high",
            "code": "hooks-with-progressive-images",
            "title": "Custom character/display hooks combined with heavy progressive image loading",
            "detail": (
                f"{len(hook_files)} script(s) hook character/display behavior and "
                f"{externalized_images:,} images (~{_safe_gb(externalized_image_bytes)}) are marked for "
                "progressive download. Custom rendering hooks can receive image placeholders or unexpected "
                "surface sizes while assets stream in."
            ),
        })
    elif externalized_images >= 2500:
        raise_risk("moderate")
        findings.append({
            "level": "moderate",
            "code": "heavy-progressive-images",
            "title": f"{externalized_images:,} images externalized for progressive download",
            "detail": (
                f"About {_safe_gb(externalized_image_bytes)} of images (~{externalized_images:,} files) are fetched "
                "on demand instead of being bundled in game.data. Large scenes may show placeholders on slow connections."
            ),
        })

    if hook_files and externalized_images < 3000:
        raise_risk("moderate")
        findings.append({
            "level": "moderate",
            "code": "engine-hooks",
            "title": f"{len(hook_files)} script(s) appear to override Ren'Py character/display internals",
            "detail": (
                f"Examples: {', '.join(hook_files[:3])}. Engine monkey-patching that depends on desktop SDL "
                "behavior can misbehave under the web renderer."
            ),
        })
    elif hook_files:
        findings.append({
            "level": "moderate",
            "code": "engine-hooks",
            "title": f"{len(hook_files)} script(s) appear to override Ren'Py character/display internals",
            "detail": f"Examples: {', '.join(hook_files[:3])}.",
        })

    for code, label, items in (
        ("ctypes", "ctypes (native FFI calls)", ctypes_files),
        ("subprocess", "subprocess / shell execution", subprocess_files),
        ("raw-socket", "raw TCP/UDP sockets", socket_files),
    ):
        if items:
            raise_risk("high")
            findings.append({
                "level": "high",
                "code": code,
                "title": f"Scripts reference {label} in {len(items)} file(s)",
                "detail": (
                    f"Example: {items[0]}. Browsers do not provide this capability to WebAssembly games; "
                    "execution will fail if this code path runs."
                ),
            })

    if thread_files:
        raise_risk("moderate")
        findings.append({
            "level": "moderate",
            "code": "threading",
            "title": f"Scripts reference threads in {len(thread_files)} file(s)",
            "detail": f"Example: {thread_files[0]}. Threading support in browsers is restricted and timing differs.",
        })

    if live2d_models:
        if target_sdk_path is not None and not web_support_available:
            raise_risk("high")
            findings.append({
                "level": "high",
                "code": "live2d-runtime-missing",
                "title": f"Live2D models found ({live2d_models}) but web Cubism runtime is missing",
                "detail": (
                    "Neither the target SDK nor the server's default SDK has lib/web/live2dcubismcore.js. "
                    "Upload the Cubism Web SDK on the admin Dashboard before building."
                ),
            })
        else:
            raise_risk("moderate")
            findings.append({
                "level": "moderate",
                "code": "live2d-models",
                "title": f"Live2D content detected ({live2d_models} model file(s))",
                "detail": (
                    "Web Cubism runtime support is available and will be bundled."
                    if web_support_available else
                    "Target SDK is not cached yet; install web Live2D support so models can render."
                ),
            })

    for issue in patch_errors:
        raise_risk("high")
        findings.append({
            "level": "high",
            "code": "patch-files-invalid",
            "title": "Enabled patch files failed integrity checks",
            "detail": issue,
        })
    for issue in archive_errors[:10]:
        raise_risk("moderate")
        findings.append({
            "level": "moderate",
            "code": "archive-unreadable",
            "title": "A game archive could not be indexed",
            "detail": issue,
        })
    if invalid_rule_count:
        findings.append({
            "level": "moderate",
            "code": "invalid-progressive-rules",
            "title": f"{invalid_rule_count} malformed line(s) in progressive_download.txt",
            "detail": "Invalid progressive_download.txt lines can abort web packaging.",
        })
        raise_risk("moderate")

    if not findings:
        findings.append({
            "level": "low",
            "code": "no-static-red-flags",
            "title": "No known static web-compatibility red flags found",
            "detail": "Static checks cannot prove runtime compatibility; run target-SDK lint and test a web build.",
        })

    duration_ms = round((time.monotonic() - started) * 1000)
    return {
        "schemaVersion": 2,
        "monkeypatchScreen": monkeypatch_screen_result,
        "buildLane": build_lane,
        "hostOverride": host_override if plugin_lane_mode else None,
        "laneResolution": lane_resolution,
        "targetRelease": target_release,
        "policy": policy,
        "engineVersion": game_version,
        "legacyImageLookup": lookup_mode,
        "compressAssets": bool(compress_assets),
        "buildRecipe": build_recipe,
        "recipeHash": recipe_hash,
        "legacyWebPackaging": legacy_web_packaging,
        "targetSdkCached": target_sdk_path is not None,
        "riskLevel": risk_level,
        "buildBlocked": bool(build_block_reasons),
        "buildBlockReasons": build_block_reasons,
        "findings": findings,
        "counts": {
            "archives": archive_count,
            "scripts": len(ordered_scripts),
            "images": image_count,
            "videos": len(videos),
            "nativePlugins": len(native_plugins),
            "live2dModels": live2d_models,
        },
        "checks": {
            "nativePlugins": {
                "count": len(native_plugins),
                "sizeBytes": native_plugin_bytes,
                "examples": native_plugins[:MAX_ISSUE_EXAMPLES],
            },
            "rpycAst": rpyc_summary,
            "keywordSpeakerSource": kw_scan,
            "searchPrefixes": search_prefixes_check,
            "moviePaths": movie_path_check,
            "renpySymbols": symbol_check,
            "overlayParity": {
                "mode": "modeled-in-memory" if plugin_lane_mode else "source-scripts-unpatched-normalizer",
                "normalizerAppliedInBuild": plugin_lane_mode,
                "normalizerRewrites": norm_rewrite_count,
                "normalizerFilesRewritten": norm_file_count,
                "compressAssets": bool(compress_assets),
                "legacyImageLookup": lookup_mode,
                "note": (
                    "Script text for Movie/symbol lookups is modeled with the same pre-parse normalizer as builds, and "
                    "search_prefixes decision uses the same collision guard as config_profile/build. Runtime-only plugin "
                    "overlays and compression encoding are not executed during static preflight."
                ),
            },
            "video": {
                "count": len(videos),
                "videoBytes": video_bytes,
                "strippedCount": stripped_video_count,
                "strippedBytes": stripped_video_bytes,
                "usesMovieApi": len(movie_api_files) > 0,
                "movieApiFileCount": len(movie_api_files),
                "examples": [p for p, _ in videos[:10]],
            },
            "live2d": {
                "modelCount": live2d_models,
                "targetWebRuntime": target_web_runtime,
                "defaultWebSupport": default_web_support,
                "webSupportAvailable": web_support_available,
            },
            "engineHooks": {
                "fileCount": len(hook_files),
                "examples": hook_files[:MAX_ISSUE_EXAMPLES],
            },
            "nonBrowserApis": {
                "ctypes": {"count": len(ctypes_files), "examples": ctypes_files[:10]},
                "subprocess": {"count": len(subprocess_files), "examples": subprocess_files[:10]},
                "socket": {"count": len(socket_files), "examples": socket_files[:10]},
                "threading": {"count": len(thread_files), "examples": thread_files[:10]},
            },
            "progressive": {
                "imageCount": image_count,
                "imageBytes": image_bytes,
                "externalizedImageCount": externalized_images,
                "externalizedImageBytes": externalized_image_bytes,
                "rulesSource": rules_source,
                "invalidRuleCount": invalid_rule_count,
            },
            "patches": {
                "appliedCount": len(applied_patches),
                "applied": applied_patches,
                "errorCount": len(patch_errors),
            },
        },
        "nativeStream": {
            "linuxRuntimeDir": linux_runtime_dir,
            "launchScript": launch_scripts[0] if launch_scripts else None,
            "windowsOnlyNativePlugins": windows_only_plugins,
            "suitableForNativeStream": linux_runtime_dir,
        },
        "scanTruncated": scan_truncated,
        "durationMs": duration_ms,
    }


def extract_overlay_archives(overlay: Path, work_dir: Path) -> int:
    """Extract overlay .rpa symlinks safely into the owned overlay directory."""
    archives = sorted(overlay.rglob("*.rpa"))
    if not archives:
        return 0
    extract_root = work_dir / "rpa-extract"
    count = 0
    for number, archive in enumerate(archives, 1):
        destination = extract_root / str(number)
        destination.mkdir(parents=True, exist_ok=True)
        reader = UnRPA(str(archive), verbosity=100, path=str(destination), mkdir=True)
        reader.extract_files()
        for dirpath, _dirnames, filenames in os.walk(destination):
            rel_dir = Path(dirpath).relative_to(destination)
            target_dir = archive.parent / rel_dir
            target_dir.mkdir(parents=True, exist_ok=True)
            for name in filenames:
                target = target_dir / name
                if target.is_symlink() or target.is_file():
                    target.unlink()
                shutil.move(str(Path(dirpath) / name), str(target))
        if archive.is_symlink() or archive.is_file():
            archive.unlink()
        shutil.rmtree(destination, ignore_errors=True)
        count += 1
    shutil.rmtree(extract_root, ignore_errors=True)
    return count


def prepare_preflight_overlay(builder, game_path: str, work_dir: Path, patches: list | None, game_id: str | None) -> Path:
    """Create a disposable overlay matching the build's archive and patch layout."""
    overlay = work_dir / "game-src"
    create_source_overlay(game_path, overlay)
    extract_overlay_archives(overlay, work_dir)
    if patches:
        if not game_id or not re.fullmatch(r"[a-f0-9]{32}", game_id):
            raise ValueError("A valid gameId is required to apply enabled patches")
        apply_patches(str(overlay), str(getattr(builder, "patch_storage_path", Path(builder.web_builds_path) / ".vnm-patches")), game_id, patches)
    return overlay
