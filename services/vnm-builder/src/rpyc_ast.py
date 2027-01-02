"""Non-executing .rpyc AST/pickle compatibility fingerprint.

Inspects pickle opcodes with pickletools.genops (plus a tiny literal-only stack
model) without importing or instantiating game classes. Never executes game
code, never writes files, and bounds both decompression and opcode counts.
"""

from __future__ import annotations

from collections import Counter
import os
from pathlib import Path
import pickletools
import re
import struct
import zlib

RPYC2_HEADER = b"RENPY RPC2"
MAX_RPYC_FILE_BYTES = 8 * 1024 * 1024
MAX_RPYC_SLOT_BYTES = 32 * 1024 * 1024
MAX_OPCODES_PER_SLOT = 500_000
MAX_GLOBAL_OPCODES = 3_000_000
MAX_SAMPLED_RPYC = 500
MAX_EXAMPLES = 10

_INT_OPCODES = {"BININT", "BININT1", "BININT2", "INT", "LONG1", "LONG4"}
_STRING_OPCODES = {"SHORT_BINUNICODE", "BINUNICODE", "BINUNICODE8", "UNICODE", "STRING", "SHORT_BINSTRING", "BINSTRING"}
_BYTES_OPCODES = {"BINBYTES", "SHORT_BINBYTES", "BINBYTES8", "BYTEARRAY8"}
_UNKNOWN = object()
_PYEXPR_CLS = object()


def release_tuple(release: str | None) -> tuple[int, ...] | None:
    if not release:
        return None
    match = re.match(r"^\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?", str(release))
    if not match:
        return None
    parts = [int(part) if part is not None else 0 for part in match.groups()]
    return tuple(parts[:3])


def _decompress_bounded(data: bytes, limit: int) -> bytes:
    if len(data) > limit * 2:
        raise ValueError("compressed payload exceeds limit")
    d = zlib.decompressobj()
    out = d.decompress(data, limit + 1)
    if len(out) > limit or d.unconsumed_tail:
        raise ValueError("decompressed payload exceeds limit")
    return out


def rpyc_slot_payload(raw: bytes, slot: int, limit: int = MAX_RPYC_SLOT_BYTES) -> bytes | None:
    """Extract and decompress one .rpyc slot (slot 2 AST or slot 1 pre-transform AST)."""
    if not raw.startswith(RPYC2_HEADER):
        return _decompress_bounded(raw, limit) if slot == 1 else None
    pos = len(RPYC2_HEADER)
    header_end = min(len(raw), 1024)
    while pos + 12 <= header_end:
        entry_slot, offset, length = struct.unpack("<III", raw[pos:pos + 12])
        pos += 12
        if entry_slot == 0 and offset == 0 and length == 0:
            break
        if entry_slot == slot:
            if length <= 0 or offset < 0 or offset + length > len(raw):
                raise ValueError("invalid rpyc slot bounds")
            return _decompress_bounded(raw[offset:offset + length], limit)
    return None


def _coerce_py_value(py_obj) -> tuple[int | str, bool]:
    """Return (py value or marker, is_strict_flag_bit_set) for one PyExpr args tuple."""
    if isinstance(py_obj, int) and not isinstance(py_obj, bool):
        return py_obj, bool(py_obj & 0x80)
    return "non-int", False


def slot_protocol(bindata: bytes) -> int:
    """Return pickle PROTO version from header byte in O(1), or 0 for protocol 0/1."""
    if len(bindata) >= 2 and bindata[0] == 0x80:
        return bindata[1]
    return 0


def inspect_slot_opcodes(bindata: bytes, out: dict, max_opcodes: int = MAX_OPCODES_PER_SLOT, _counter: dict | None = None) -> None:
    """Fold PyExpr constructor args and max PROTO out of a pickle byte string in place.

    `out` keys mutated: `pyValues` (Counter keyed by int|str), `argLengths` (Counter),
    `maxProtocol` (int), `pyExprCount` (int), `strictPyCount` (int), `error` (bool),
    `truncated` (bool).
    """
    stack: list = []
    marks: list[int] = []
    memo: dict[int, object] = {}
    n_ops = 0
    try:
        for opcode, arg, _pos in pickletools.genops(bindata):
            n_ops += 1
            if n_ops > max_opcodes:
                out["truncated"] = True
                break
            if _counter is not None:
                _counter["n"] = n_ops
            name = opcode.name
            if name == "STOP":
                break
            if name == "PROTO":
                try:
                    p = int(arg)
                except (TypeError, ValueError):
                    p = 0
                if p > out["maxProtocol"]:
                    out["maxProtocol"] = p
            elif name in _INT_OPCODES:
                try:
                    stack.append(int(arg))
                except (TypeError, ValueError):
                    stack.append(_UNKNOWN)
            elif name in ("NEWTRUE", "NEWFALSE", "NONE"):
                stack.append(_UNKNOWN)
            elif name in _STRING_OPCODES:
                if isinstance(arg, str) and "setdefaultencoding" in arg:
                    out["py2LegacySymbols"]["setdefaultencoding"] += 1
                stack.append(arg if isinstance(arg, str) and len(arg) <= 80 else _UNKNOWN)
            elif name in _BYTES_OPCODES:
                if isinstance(arg, (bytes, bytearray)) and b"setdefaultencoding" in bytes(arg):
                    out["py2LegacySymbols"]["setdefaultencoding"] += 1
                stack.append(_UNKNOWN)
            elif name == "MARK":
                marks.append(len(stack))
            elif name == "EMPTY_TUPLE":
                stack.append(())
            elif name in ("TUPLE1", "TUPLE2", "TUPLE3"):
                count = int(name[-1])
                if len(stack) < count:
                    raise ValueError("tuple underflow")
                items = stack[-count:]
                del stack[-count:]
                stack.append(tuple(items))
            elif name == "TUPLE":
                if not marks:
                    raise ValueError("missing mark for tuple")
                m = marks.pop()
                items = tuple(stack[m:])
                del stack[m:]
                stack.append(items)
            elif name == "GLOBAL":
                raw = str(arg or "")
                mod, _sep, cls_name = raw.rpartition(" ")
                stack.append(_PYEXPR_CLS if cls_name == "PyExpr" else _UNKNOWN)
            elif name == "STACK_GLOBAL":
                cls_name = stack.pop() if stack else _UNKNOWN
                _mod = stack.pop() if stack else _UNKNOWN
                stack.append(_PYEXPR_CLS if cls_name == "PyExpr" else _UNKNOWN)
            elif name in ("BINPUT", "LONG_BINPUT", "PUT"):
                try:
                    memo[int(arg)] = stack[-1]
                except (IndexError, TypeError, ValueError):
                    pass
            elif name in ("BINGET", "LONG_BINGET", "GET"):
                try:
                    stack.append(memo.get(int(arg), _UNKNOWN))
                except (TypeError, ValueError):
                    stack.append(_UNKNOWN)
            elif name == "MEMOIZE":
                if stack:
                    memo[len(memo)] = stack[-1]
            elif name == "DUP":
                stack.append(stack[-1] if stack else _UNKNOWN)
            elif name == "POP":
                if stack:
                    stack.pop()
            elif name == "POP_MARK":
                if marks:
                    m = marks.pop()
                    del stack[m:]
            elif name in ("REDUCE", "NEWOBJ", "NEWOBJ_EX"):
                if name == "NEWOBJ_EX":
                    if len(stack) < 3:
                        raise ValueError("NEWOBJ_EX underflow")
                    _kw = stack.pop()
                    args = stack.pop()
                    func = stack.pop()
                else:
                    if len(stack) < 2:
                        raise ValueError(f"{name} underflow")
                    args = stack.pop()
                    func = stack.pop()
                if func is _PYEXPR_CLS and isinstance(args, tuple):
                    out["pyExprCount"] += 1
                    out["argLengths"][len(args)] += 1
                    py_raw = 2 if len(args) == 3 else (args[3] if len(args) >= 4 else _UNKNOWN)
                    py_key, is_strict = _coerce_py_value(py_raw)
                    out["pyValues"][py_key] += 1
                    if is_strict:
                        out["strictPyCount"] += 1
                stack.append(_UNKNOWN)
            elif name == "BUILD":
                if stack:
                    # BUILD replaces instance top with itself (keep stack height 1).
                    stack[-1] = _UNKNOWN
            elif name in ("EMPTY_LIST", "EMPTY_DICT", "EMPTY_SET", "EMPTY_BYTEARRAY"):
                stack.append(_UNKNOWN)
            elif name in ("LIST", "DICT", "SET", "FROZENSET"):
                if not marks:
                    raise ValueError("missing mark for container")
                m = marks.pop()
                del stack[m:]
                stack.append(_UNKNOWN)
            elif name in ("SETITEM",):
                if len(stack) >= 3:
                    val = stack.pop()
                    _key = stack.pop()
                    stack[-1] = _UNKNOWN
            elif name in ("APPEND", "ADDITEM"):
                if stack:
                    stack.pop()
            elif name in ("APPENDS", "SETITEMS", "ADDITEMS"):
                if not marks:
                    raise ValueError("missing mark for container batch")
                m = marks.pop()
                # Keep container below mark, remove pushed batch items.
                del stack[m:]
            elif name == "PERSID":
                stack.append(_UNKNOWN)
            elif name == "BINPERSID":
                if stack:
                    stack[-1] = _UNKNOWN
            elif name in ("EXT1", "EXT2", "EXT4"):
                stack.append(_UNKNOWN)
            elif name in ("OBJ", "INST"):
                if name == "OBJ":
                    if not marks:
                        raise ValueError("missing mark for OBJ")
                    m = marks.pop()
                    del stack[m:]
                    stack.append(_UNKNOWN)
                else:
                    if marks:
                        m = marks.pop()
                        del stack[m:]
                    stack.append(_UNKNOWN)
    except Exception:
        out["error"] = True


def _new_slot_stats() -> dict:
    return {
        "pyValues": Counter(),
        "argLengths": Counter(),
        "maxProtocol": 0,
        "pyExprCount": 0,
        "strictPyCount": 0,
        "py2LegacySymbols": Counter(),
        "error": False,
        "truncated": False,
    }


def inspect_rpyc_bytes(raw: bytes, opcode_cap: int = MAX_OPCODES_PER_SLOT) -> dict:
    """Inspect one .rpyc file (public helper used in tests)."""
    return _inspect_rpyc_budgeted(raw, opcode_cap)


def _is_sibling_source(stem: str, exts: set[str]) -> bool:
    return (stem + ".rpy") in exts or (stem + "._ren.py") in exts


def host_pyexpr_supports_py(host_release: str | None, py_value: int | str) -> bool:
    """Mirror Cython PyExpr_new validation for the given host release."""
    rel = release_tuple(host_release)
    if rel is None:
        return False
    if py_value == "non-int":
        return False
    # Pure Python PyExpr on < 8.4 (7.x Py2 and 7.5-8.3): __new__ accepts (s, fn, line[, py]).
    if rel < (8, 4):
        return py_value in (2, 3)
    if rel < (8, 6):
        # Cython 8.4.1-8.5.x: py must be 2 or 3 (PY_STRICT flag unknown).
        return py_value in (2, 3)
    # Cython >= 8.6: (py & ~PY_STRICT) in (2, 3), PY_STRICT = 0x80.
    return (py_value & ~0x80) in (2, 3)


def evaluate_rpyc_compatibility(summary: dict, host_release: str | None, lane: str | None = None) -> dict:
    """Evaluate whether a host can load scripts' existing .rpyc AST pickles."""
    rel = release_tuple(host_release)
    reasons: list[str] = []
    if rel is None:
        reasons.append("Selected build host SDK release is unknown.")
        return {"hostCompatible": False, "reasons": reasons}

    is_py2_host = rel[0] < 8
    max_proto = int(summary.get("maxProtocol") or 0)
    if max_proto > 5:
        reasons.append(f"Scripts contain pickle protocol {max_proto}, above Python 3 max protocol 5.")
    elif is_py2_host and max_proto > 2:
        reasons.append(
            f"Scripts contain .rpyc pickle protocol {max_proto}, which the Python 2 host ({host_release}) cannot read (max protocol 2)."
        )

    py_values = summary.get("pyValues") or {}
    unsupported_py: dict[str, int] = {}
    for key, count in py_values.items():
        py_val: int | str
        try:
            py_val = int(key) if str(key).lstrip("-").isdigit() else "non-int"
        except ValueError:
            py_val = "non-int"
        if not host_pyexpr_supports_py(host_release, py_val):
            unsupported_py[str(py_val)] = int(count)
    if unsupported_py:
        sample_vals = ", ".join(sorted(unsupported_py.keys())[:6])
        reasons.append(
            f"Existing .rpyc files contain PyExpr py values ({sample_vals}) that build host {host_release} rejects at load time "
            f"(py={sample_vals} vs expected 2/3; py values with 0x80 flag come from Ren'Py 8.6+). Build host SDK must match or exceed the .rpyc AST producer."
        )

    return {
        "hostCompatible": not reasons,
        "hostRelease": host_release,
        "unsupportedPyValues": unsupported_py,
        "maxProtocol": max_proto,
        "hostMaxProtocol": 2 if is_py2_host else 5,
        "reasons": reasons,
    }


def game_engine_too_new_reason(game_version: str | None, host_release: str | None, lane: str | None) -> str | None:
    """Return rejection message when a py3-modern game engine exceeds its lane host."""
    if lane != "py3-modern":
        return None
    rel_host = release_tuple(release_version_clean(host_release))
    rel_game = release_tuple(release_version_clean(game_version))
    if not rel_host or not rel_game or rel_game <= rel_host:
        return None
    game_r = ".".join(str(x) for x in rel_game)
    host_r = ".".join(str(x) for x in rel_host)
    return (
        f"Unsupported Py3 build target: game engine Ren'Py {game_r} is newer than pinned py3-modern build host {host_r}. "
        f"Set PY3_MODERN_HOST_SDK to a compatible newer cached SDK release before building."
    )


def release_version_clean(value: str | None) -> str | None:
    """Local lightweight X.Y.Z extractor avoiding sdk_manager circular import."""
    if not value:
        return None
    match = re.match(r"^\s*(\d+)\.(\d+)\.(\d+)", str(value))
    return f"{int(match.group(1))}.{int(match.group(2))}.{int(match.group(3))}" if match else None


def select_strided(items: list, limit: int) -> list:
    """Deterministically pick up to `limit` items spread across sorted list."""
    if len(items) <= limit:
        return list(items)
    step = len(items) / float(limit)
    return [items[int(i * step)] for i in range(limit)]


def collect_rpyc_samples(ordered_items: list, budget: int = MAX_GLOBAL_OPCODES) -> list:
    """Run inspect_rpyc_bytes under a shared opcode budget across strided sample.

    `ordered_items` is a list of (rel_path, raw_bytes) sorted by rel_path. Raw
    bytes are already bounded in size by the caller; protocol version is read
    O(1) from the header even when the opcode budget runs out.
    """
    samples: list[tuple[str, dict]] = []
    remaining = max(0, budget)
    for path, raw in select_strided(ordered_items, MAX_SAMPLED_RPYC):
        per_file_cap = min(MAX_OPCODES_PER_SLOT, remaining)
        s = _inspect_rpyc_budgeted(raw, per_file_cap)
        samples.append((path, s))
        remaining = max(0, remaining - s["opcodesUsed"])
    return samples


def _inspect_rpyc_budgeted(raw: bytes, opcode_cap: int) -> dict:
    combined = {
        "pyValues": Counter(),
        "argLengths": Counter(),
        "maxProtocol": 0,
        "pyExprCount": 0,
        "strictPyCount": 0,
        "py2LegacySymbols": Counter(),
        "slotsChecked": 0,
        "slotsFailed": 0,
        "truncated": False,
        "opcodesUsed": 0,
    }
    partial_fallback = None
    chosen = None
    for slot in (2, 1):
        try:
            payload = rpyc_slot_payload(raw, slot)
        except Exception:
            payload = None
            combined["slotsChecked"] += 1
            combined["slotsFailed"] += 1
            continue
        if payload is None:
            continue
        combined["slotsChecked"] += 1
        combined["maxProtocol"] = max(combined["maxProtocol"], slot_protocol(payload))
        stats = _new_slot_stats()
        # Count opcodes via a small counter dict wrapper.
        counter = {"n": 0}
        inspect_slot_opcodes(payload, stats, max_opcodes=max(0, min(opcode_cap, MAX_OPCODES_PER_SLOT)), _counter=counter)
        combined["opcodesUsed"] += counter["n"]
        if partial_fallback is None:
            partial_fallback = stats
        if not stats["error"]:
            chosen = stats
            break
        combined["slotsFailed"] += 1
    picked = chosen if chosen is not None else partial_fallback
    if picked is not None:
        combined["pyValues"].update(picked["pyValues"])
        combined["argLengths"].update(picked["argLengths"])
        combined["pyExprCount"] += picked["pyExprCount"]
        combined["strictPyCount"] += picked["strictPyCount"]
        combined["py2LegacySymbols"].update(picked.get("py2LegacySymbols") or {})
        combined["truncated"] = combined["truncated"] or picked["truncated"]
    return combined


def summarize_rpyc_collection(samples: list[tuple[str, dict]], all_rpyc_keys: set[str], all_paths_keys: set[str], host_release: str | None, lane: str | None = None) -> dict:
    """Aggregate per-file inspect_rpyc_bytes results into the report block."""
    py_values: Counter = Counter()
    arg_lengths: Counter = Counter()
    max_protocol = 0
    py_expr_count = 0
    strict_py_count = 0
    truncated_files = 0
    py2_legacy_symbols: Counter = Counter()
    py2_legacy_files: list[str] = []
    for _path, s in samples:
        py_values.update(s["pyValues"])
        arg_lengths.update(s["argLengths"])
        max_protocol = max(max_protocol, s["maxProtocol"])
        py_expr_count += s["pyExprCount"]
        strict_py_count += s["strictPyCount"]
        legacy_syms = s.get("py2LegacySymbols") or {}
        if legacy_syms:
            py2_legacy_symbols.update(legacy_syms)
            if _path and len(py2_legacy_files) < MAX_EXAMPLES:
                py2_legacy_files.append(_path)
        if s["truncated"]:
            truncated_files += 1

    compiled_only = 0
    for key in all_rpyc_keys:
        stem = key[:-5] if key.lower().endswith(".rpyc") else key[:-6]
        if key.lower().endswith(".rpyc") and not _is_sibling_source(stem, all_paths_keys):
            compiled_only += 1

    summary = {
        "rpycCount": len(all_rpyc_keys),
        "rpycScanned": len(samples),
        "scanTruncated": len(all_rpyc_keys) > len(samples),
        "compiledOnlyCount": compiled_only,
        "pyExprCount": py_expr_count,
        "pyExprArgLengths": {str(k): int(v) for k, v in sorted(arg_lengths.items())},
        "pyValues": {str(k): int(v) for k, v in sorted(py_values.items(), key=lambda kv: str(kv[0]))},
        "strictPyCount": strict_py_count,
        "maxProtocol": max_protocol,
        "py2LegacySymbols": {k: int(v) for k, v in sorted(py2_legacy_symbols.items()) if v},
        "py2LegacySymbolFiles": py2_legacy_files,
        "truncatedFileCount": truncated_files,
        "examples": [p for p, _ in samples[:MAX_EXAMPLES] if p],
    }
    compat = evaluate_rpyc_compatibility(summary, host_release, lane)
    summary.update(compat)
    # Drop internal pass list reference.
    return summary


def scan_game_tree_rpyc(game_dir: Path, host_release: str | None, lane: str | None = None) -> dict:
    """Scan unpacked game/ scripts on disk (used by builder pre-web_build backstop).

    Fast path on already-unpacked overlays (archives have already been expanded
    into game/ by _prepare_archives). Loose .rpyc files only; .rpa files still
    present (not unpacked in some test/adapter paths) are ignored here because
    preflight scans archives separately.
    """
    paths: set[str] = set()
    rpyc_paths: list[Path] = []
    for dirpath, _dirnames, filenames in os.walk(game_dir):
        for name in filenames:
            ext = os.path.splitext(name)[1].lower()
            if ext not in (".rpy", ".rpyc"):
                continue
            full = Path(dirpath) / name
            rel = "game/" + full.relative_to(game_dir).as_posix()
            paths.add(rel)
            if ext == ".rpyc":
                rpyc_paths.append(full)
    rpyc_paths.sort()
    rpyc_keys = {("game/" + p.relative_to(game_dir).as_posix()) for p in rpyc_paths}
    loaded: list[tuple[str, bytes]] = []
    for full in select_strided(rpyc_paths, MAX_SAMPLED_RPYC):
        try:
            size = full.stat().st_size
            if size > MAX_RPYC_FILE_BYTES:
                continue
            loaded.append(("game/" + full.relative_to(game_dir).as_posix(), full.read_bytes()))
        except OSError:
            continue
    samples = collect_rpyc_samples(loaded)
    summary = summarize_rpyc_collection(samples, rpyc_keys, paths, host_release, lane)
    return summary


def assert_host_can_load_rpyc(summary: dict, game_version: str | None, host_release: str | None, lane: str) -> None:
    """Raise RuntimeError when lane policy or .rpyc fingerprint rules out this host."""
    engine_reason = game_engine_too_new_reason(game_version, host_release, lane)
    if engine_reason:
        raise RuntimeError(engine_reason)
    compat = summary.get("hostCompatible")
    if compat is False:
        reasons = "; ".join(summary.get("reasons") or [])
        raise RuntimeError(f".rpyc scripts cannot be loaded by lane host SDK {host_release}: {reasons}")
