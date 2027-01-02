"""Engine config-default compatibility profile derivation (non-executing).

Compares literal assignments in a game's bundled `renpy/config.py` against the
host SDK's `renpy/config.py` via `ast.literal_eval` (never executes Python 2 or
dynamic config code), filters through a curated source-reviewed allowlist, and
emits one guarded early-init `.rpy` file with Python 2/3 compatible literals.
"""

from __future__ import annotations

import ast
import io
import re
import tokenize
from pathlib import Path
from typing import Any

# Allowlist of semantic config keys verified in upstream `renpy/config.py` diffs.
# Other config keys must NOT be applied blindly (paths/internal values differ by host).
DEFAULT_CONFIG_ALLOWLIST = ("search_prefixes",)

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


def build_config_profile_shim(
    bundled_config_path: str | Path | None,
    host_config_path: str | Path | None,
    *,
    allowlist: tuple[str, ...] | list[str] = DEFAULT_CONFIG_ALLOWLIST,
    init_priority: int = -900,
) -> tuple[str, dict[str, Any]]:
    """Build guarded config-default shim `.rpy` text and metadata manifest.

    Guards with `if config.<key> == <host_default>:` so an explicit game setting
    already applied to a non-host value is not overwritten. Returns ("", meta)
    when no compatible differences exist.
    """
    meta: dict[str, Any] = {
        "allowlist": list(allowlist),
        "changes": {},
        "skipped": [],
    }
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
