"""Engine config-default compatibility profile derivation (non-executing).

Compares literal assignments in a game's bundled `renpy/config.py` against the
host SDK's `renpy/config.py` via `ast.literal_eval` (never executes Python 2 or
dynamic config code), filters through a curated source-reviewed allowlist, and
emits one guarded early-init `.rpy` file with Python 2/3 compatible literals.
"""

from __future__ import annotations

import ast
import io
import os
import re
import tokenize
import unicodedata
from pathlib import Path
from typing import Any

# Allowlist of semantic config keys verified in upstream `renpy/config.py` diffs.
# Other config keys must NOT be applied blindly (paths/internal values differ by host).
DEFAULT_CONFIG_ALLOWLIST = ("search_prefixes",)

VALID_IMAGE_LOOKUP_MODES = ("auto", "on", "off")
MAX_COLLISION_EXAMPLES = 25
MAX_AMBIGUOUS_EXAMPLES = 10
ASSET_EXCLUDED_EXTENSIONS = {".rpy", ".rpyc", ".rpym", ".rpymc", ".py", ".pyc"}

ASSIGN_LINE_RE = re.compile(r"^([A-Za-z_]\w*)\s*=\s*(.+)$")


def _offset_at(text: str, line_no: int, col: int) -> int:
    """Convert 1-based line / 0-based column to string offset."""
    lines = text.splitlines(keepends=True)
    return sum(len(lines[i]) for i in range(min(line_no - 1, len(lines)))) + col


def _literal_from_lines(lines: list[str], start_idx: int) -> tuple[Any, bool]:
    """Try to parse a literal RHS from line start_idx (up to 12 lines).

    Uses tokenize to find exact literal token bounds (stripping trailing comments
    safely even when strings contain '#'), then `ast.literal_eval`.
    """
    acc = ""
    for offset in range(0, 12):
        idx = start_idx + offset
        if idx >= len(lines):
            break
        acc += ("\n" if offset else "") + lines[idx]
        try:
            tokens = list(tokenize.generate_tokens(io.StringIO(acc).readline))
        except (tokenize.TokenError, IndentationError, SyntaxError):
            continue

        first_tok = None
        last_end = None
        bracket_depth = 0
        for tok in tokens:
            if tok.type == tokenize.ENDMARKER:
                break
            if tok.type in (tokenize.NEWLINE, tokenize.NL):
                if bracket_depth == 0 and tok.type == tokenize.NEWLINE and last_end is not None:
                    break
                continue
            if tok.type == tokenize.COMMENT:
                if bracket_depth == 0:
                    break
                continue
            if first_tok is None:
                first_tok = tok.start
            last_end = tok.end
            if tok.string in ("(", "[", "{"):
                bracket_depth += 1
            elif tok.string in (")", "]", "}"):
                bracket_depth -= 1

        if first_tok is None or last_end is None:
            continue
        expr_src = acc[_offset_at(acc, *first_tok): _offset_at(acc, *last_end)]
        try:
            value = ast.literal_eval(expr_src)
            return value, True
        except (ValueError, SyntaxError, MemoryError, RecursionError):
            continue
    return None, False


def read_literal_config_assignments(config_path: str | Path) -> dict[str, Any]:
    """Read top-level literal assignments from a `config.py` without executing it.

    Returns dict of key -> literal value. Non-literal or dynamic assignments are
    omitted (left alone). Works on both Python 2 and Python 3 config.py text.
    """
    text = Path(config_path).read_text(encoding="utf-8", errors="replace")
    # Strip single leading BOM if present.
    if text.startswith("\ufeff"):
        text = text[1:]
    lines = text.splitlines()
    result: dict[str, Any] = {}

    i = 0
    while i < len(lines):
        line = lines[i]
        if not line.startswith((" ", "\t")) and not line.lstrip().startswith("#"):
            m = ASSIGN_LINE_RE.match(line)
            if m:
                key = m.group(1)
                rhs_lines = [m.group(2)] + lines[i + 1:]
                value, ok = _literal_from_lines(rhs_lines, 0)
                if ok:
                    result[key] = value
        i += 1
    return result


def _py_repr(value: Any) -> str:
    """repr producing Python 2.7 and Python 3 compatible literal syntax."""
    return repr(value)


def normalize_image_lookup_mode(value: str | None) -> str:
    if value is None or value == "":
        return "auto"
    if value not in VALID_IMAGE_LOOKUP_MODES:
        raise ValueError("legacyImageLookup must be one of: auto, on, off")
    return value


def clean_prefix_list(value: Any) -> list[str] | None:
    if not isinstance(value, list) or not all(isinstance(p, str) for p in value):
        return None
    out: list[str] = []
    for p in value:
        clean = p.replace("\\", "/")
        if clean and not clean.endswith("/"):
            clean += "/"
        clean = clean.lstrip("/")
        if ".." in clean.split("/"):
            return None
        if clean not in out:
            out.append(clean)
    return out


def _normalize_rel_asset(value: str) -> str:
    clean = str(value).replace("\\", "/").lstrip("/")
    if clean.startswith("game/"):
        clean = clean[len("game/"):]
    if not clean or ".." in clean.split("/"):
        return ""
    return clean


def build_lower_file_map(file_set: Any) -> dict[str, str]:
    """Mirror Ren'Py loader `lower_map` (NFC lowercase path -> canonical path)."""
    out: dict[str, str] = {}
    for path in sorted(file_set):
        norm = path.replace("\\", "/")
        out[unicodedata.normalize("NFC", norm.lower())] = norm
    return out


def _resolve_rel_with_map(rel: str, prefixes: list[str], lower_map: dict[str, str]) -> str | None:
    clean = _normalize_rel_asset(rel)
    if not clean:
        return None
    for prefix in prefixes:
        candidate = f"game/{prefix}{clean}"
        hit = lower_map.get(unicodedata.normalize("NFC", candidate.lower()))
        if hit is not None:
            return hit
    return None


def resolve_asset_rel(rel: str, prefixes: list[str], file_set: set[str]) -> str | None:
    """Resolve `rel` under Ren'Py `config.search_prefixes` order (inside game/).

    Mirrors Ren'Py loader `loadable`/`load_core` `lower_map` case-insensitive NFC
    matching. Returns the matching canonical project-root-relative path or None.
    """
    return _resolve_rel_with_map(rel, prefixes, build_lower_file_map(file_set))


def list_overlay_game_files(overlay_dir: str | Path) -> list[str]:
    """Collect project-root-relative game/... paths from an overlay directory."""
    root = Path(overlay_dir)
    game_dir = root / "game"
    if not game_dir.is_dir():
        return []
    out: list[str] = []
    for dirpath, _dirnames, filenames in os.walk(game_dir):
        for name in filenames:
            full = Path(dirpath) / name
            out.append(full.relative_to(root).as_posix())
    return out


def analyze_prefix_collisions(
    candidate_prefixes: list[str],
    host_prefixes: list[str],
    game_files: Any,
    referenced_rel_paths: Any = None,
) -> dict[str, Any]:
    """Compare asset resolution between host and candidate search prefixes.

    A collision is a relative asset path that resolved to an existing file under
    host prefixes but resolves to a different file (shadowed) or nothing
    (unresolved) under candidate prefixes. Merely gaining a new resolution or
    having duplicate copies while the same file still wins is NOT a collision.
    """
    file_set = {p.replace("\\", "/") for p in game_files}
    lower_map = build_lower_file_map(file_set)
    union_prefixes = list(dict.fromkeys([*host_prefixes, *candidate_prefixes]))
    rel_candidates: set[str] = set()
    for path in file_set:
        if not path.startswith("game/"):
            continue
        lower = path.lower()
        if any(lower.endswith(ext) for ext in ASSET_EXCLUDED_EXTENSIONS):
            continue
        for prefix in union_prefixes:
            stem = f"game/{prefix}"
            if path.startswith(stem):
                rel = path[len(stem):]
                if rel:
                    rel_candidates.add(rel)

    referenced_set = {_normalize_rel_asset(r) for r in (referenced_rel_paths or ())}
    referenced_set.discard("")

    collisions: list[dict[str, Any]] = []
    collision_rels: set[str] = set()
    referenced_collision_rels: set[str] = set()
    ambiguous_examples: list[str] = []
    ambiguous_count = 0
    newly_resolved = 0

    for rel in sorted(rel_candidates):
        matches = list(dict.fromkeys(m for m in (_resolve_rel_with_map(rel, [p], lower_map) for p in candidate_prefixes) if m is not None))
        before = _resolve_rel_with_map(rel, host_prefixes, lower_map)
        after = matches[0] if matches else None
        if before is not None and after is None:
            kind = "unresolved"
            collision_rels.add(rel)
        elif before is not None and after is not None and before != after:
            kind = "shadowed"
            collision_rels.add(rel)
        else:
            kind = None
            if before is None and after is not None:
                newly_resolved += 1
        if kind is not None:
            if rel in referenced_set:
                referenced_collision_rels.add(rel)
            if len(collisions) < MAX_COLLISION_EXAMPLES:
                collisions.append({
                    "rel": rel,
                    "hostMatch": before,
                    "candidateMatch": after,
                    "kind": kind,
                })
        if len(matches) > 1:
            ambiguous_count += 1
            if (rel in referenced_set or len(ambiguous_examples) < MAX_AMBIGUOUS_EXAMPLES) and len(ambiguous_examples) < MAX_AMBIGUOUS_EXAMPLES:
                ambiguous_examples.append(rel)

    return {
        "collisionCount": len(collision_rels),
        "collisions": collisions,
        "referencedCollisionCount": len(referenced_collision_rels),
        "ambiguousCount": ambiguous_count,
        "ambiguousExamples": ambiguous_examples,
        "newlyResolvedCount": newly_resolved,
    }


def evaluate_search_prefixes(
    bundled_config_path: str | Path | None,
    host_config_path: str | Path | None,
    *,
    mode: str = "auto",
    game_files: Any = None,
    referenced_rel_paths: Any = None,
) -> dict[str, Any]:
    """Decide whether to apply bundled literal `search_prefixes` and model result."""
    mode = normalize_image_lookup_mode(mode)
    bundled: dict[str, Any] = {}
    host: dict[str, Any] = {}
    if bundled_config_path and Path(bundled_config_path).is_file():
        bundled = read_literal_config_assignments(bundled_config_path)
    if host_config_path and Path(host_config_path).is_file():
        host = read_literal_config_assignments(host_config_path)

    host_prefixes = clean_prefix_list(host.get("search_prefixes")) or [""]
    bundled_prefixes = clean_prefix_list(bundled.get("search_prefixes"))
    candidate_prefixes = bundled_prefixes
    if candidate_prefixes is None and mode == "on":
        candidate_prefixes = ["", "images/"]

    base: dict[str, Any] = {
        "mode": mode,
        "hostPrefixes": host_prefixes,
        "bundledPrefixes": bundled_prefixes,
        "candidatePrefixes": candidate_prefixes,
        "shouldApply": False,
        "reason": "not-needed",
        "valueToApply": None,
        "collisionCheck": "not-run",
        "collisionCount": 0,
        "collisions": [],
        "referencedCollisionCount": 0,
        "ambiguousCount": 0,
        "ambiguousExamples": [],
        "newlyResolvedCount": 0,
        "effectivePrefixes": list(host_prefixes),
    }

    if mode == "off":
        base["reason"] = "disabled-by-mode"
        return base

    if candidate_prefixes is None or candidate_prefixes == host_prefixes:
        base["reason"] = "not-needed" if candidate_prefixes is not None else "bundled-not-literal"
        return base

    stats = None
    if game_files is not None:
        stats = analyze_prefix_collisions(candidate_prefixes, host_prefixes, game_files, referenced_rel_paths)
        base.update(stats)
        base["collisionCheck"] = "ran"

    if mode == "auto" and stats is not None and stats["collisionCount"] > 0:
        base["reason"] = "collision-skipped"
        return base

    base["shouldApply"] = True
    base["reason"] = "mode-on-applied" if mode == "on" else "applied"
    base["valueToApply"] = list(candidate_prefixes)
    base["effectivePrefixes"] = list(candidate_prefixes)
    return base


def build_config_profile_shim(
    bundled_config_path: str | Path | None,
    host_config_path: str | Path | None,
    *,
    allowlist: tuple[str, ...] | list[str] = DEFAULT_CONFIG_ALLOWLIST,
    init_priority: int = -900,
    legacy_image_lookup: str = "auto",
    game_files: Any = None,
    referenced_rel_paths: Any = None,
) -> tuple[str, dict[str, Any]]:
    """Build guarded config-default shim `.rpy` text and metadata manifest.

    Guards with `if config.<key> == <host_default>:` so an explicit game setting
    already applied to a non-host value is not overwritten. Returns ("", meta)
    when no compatible differences exist. `search_prefixes` additionally respects
    `legacy_image_lookup` (`auto` skips on asset shadowing collisions, `on` forces,
    `off` disables).
    """
    meta: dict[str, Any] = {
        "allowlist": list(allowlist),
        "changes": {},
        "skipped": [],
    }
    search_prefix_decision = evaluate_search_prefixes(
        bundled_config_path, host_config_path,
        mode=legacy_image_lookup, game_files=game_files, referenced_rel_paths=referenced_rel_paths,
    )
    meta["searchPrefixes"] = search_prefix_decision
    if not bundled_config_path or not host_config_path:
        return "", meta

    bundled_path = Path(bundled_config_path)
    host_path = Path(host_config_path)
    if not bundled_path.is_file() or not host_path.is_file():
        return "", meta

    bundled = read_literal_config_assignments(bundled_path)
    host = read_literal_config_assignments(host_path)

    changes: list[tuple[str, Any, Any]] = []
    for key in allowlist:
        if key == "search_prefixes":
            if not search_prefix_decision["shouldApply"]:
                if search_prefix_decision["reason"] != "not-needed":
                    meta["skipped"].append({"key": key, "reason": search_prefix_decision["reason"]})
                continue
            b_val = search_prefix_decision["valueToApply"]
            h_val = search_prefix_decision["hostPrefixes"]
            changes.append((key, b_val, h_val))
            meta["changes"][key] = {"bundled": b_val, "host": h_val}
            continue
        if key not in bundled or key not in host:
            meta["skipped"].append({"key": key, "reason": "missing-literal-in-bundled-or-host"})
            continue
        b_val, h_val = bundled[key], host[key]
        if b_val == h_val:
            continue
        changes.append((key, b_val, h_val))
        meta["changes"][key] = {"bundled": b_val, "host": h_val}

    if not changes:
        return "", meta

    lines = [
        "# -*- coding: utf-8 -*-",
        "# Generated by VNoctis config-default compatibility profile.",
        f"init {init_priority} python:",
    ]
    for key, b_val, h_val in changes:
        lines.append(f"    if config.{key} == {_py_repr(h_val)}:")
        lines.append(f"        config.{key} = {_py_repr(b_val)}")
    lines.append("")
    return "\n".join(lines), meta
