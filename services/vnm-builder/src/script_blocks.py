"""Shared physical-line classification for Ren'Py script vs Python blocks.

Used by pre-parse normalization and static analysis (monkeypatch screening).
Never executes imported code. Preserves physical line numbering and newline
sequences exactly (only CRLF and LF are treated as line terminators).
"""

from __future__ import annotations

import re
import textwrap
from dataclasses import dataclass

TRIPLE_DELIMS = ('"""', "'''")
PYTHON_HEADER_RE = re.compile(
    r"^(?:init(?:\s+-?\d+)?\s+)?(?:early\s+)?python(?:\s+(?:hide|early))*\s*:"
)


@dataclass(frozen=True)
class LineInfo:
    index: int          # 0-based physical line index
    line_no: int        # 1-based physical line number
    body: str           # line content without CRLF/LF terminator
    newline: str        # "\r\n", "\n", or "" for final unterminated line
    kind: str           # "script" or "python"
    in_multiline: bool  # True if line continues an open triple-quoted string


def split_physical_lines(text: str) -> list[tuple[str, str]]:
    """Split on CRLF or LF only, keeping exact terminators on each line."""
    out: list[tuple[str, str]] = []
    start = 0
    n = len(text)
    i = 0
    while i < n:
        ch = text[i]
        if ch == "\n":
            out.append((text[start:i], "\n"))
            i += 1
            start = i
        elif ch == "\r" and i + 1 < n and text[i + 1] == "\n":
            out.append((text[start:i], "\r\n"))
            i += 2
            start = i
        else:
            i += 1
    if start < n:
        out.append((text[start:], ""))
    return out


def indent_width(line: str) -> int:
    """Leading whitespace width (tab = 4 columns for relative comparisons)."""
    ws = line[: len(line) - len(line.lstrip(" \t"))]
    return len(ws.expandtabs(4))


def leading_ws(line: str) -> str:
    return line[: len(line) - len(line.lstrip(" \t"))]


def _unescaped_triple_count(line: str, delim: str) -> int:
    count = 0
    pos = 0
    while True:
        idx = line.find(delim, pos)
        if idx < 0:
            return count
        bs = 0
        j = idx - 1
        while j >= 0 and line[j] == "\\":
            bs += 1
            j -= 1
        if bs % 2 == 0:
            count += 1
        pos = idx + len(delim)


def scan_triple_state(line: str, current: str | None) -> str | None:
    """Return new open triple-quote delimiter (or None) after one line.

    Tracks only the active delimiter while inside a multiline string, and the
    first opened delimiter when outside one. Deliberately conservative: parity
    of unescaped delimiters on the line determines net state change.
    """
    if current is not None:
        return None if _unescaped_triple_count(line, current) % 2 == 1 else current

    # Find the earliest unescaped triple-quote opener on the line.
    best_pos = None
    best_delim = None
    for delim in TRIPLE_DELIMS:
        pos = 0
        while True:
            idx = line.find(delim, pos)
            if idx < 0:
                break
            bs = 0
            j = idx - 1
            while j >= 0 and line[j] == "\\":
                bs += 1
                j -= 1
            if bs % 2 == 0 and (best_pos is None or idx < best_pos):
                best_pos = idx
                best_delim = delim
                break
            pos = idx + len(delim)
    if best_delim is None:
        return None
    if _unescaped_triple_count(line, best_delim) % 2 == 1:
        return best_delim
    return None


def classify_lines(text: str) -> list[LineInfo]:
    """Classify every physical line as inside a Python block or script context."""
    result: list[LineInfo] = []
    py_col: int | None = None
    py_ml: str | None = None
    script_ml: str | None = None

    for idx, (body, nl) in enumerate(split_physical_lines(text)):
        line_no = idx + 1
        stripped = body.lstrip(" \t")
        is_blank_or_comment = (not stripped) or stripped.startswith("#")

        if py_col is not None:
            # While inside an open Python triple-quoted string, indentation never
            # ends the Python block (string content may start at column 0).
            if py_ml is None and not is_blank_or_comment and indent_width(body) <= py_col:
                py_col = None
                # Fall through to script handling for this line.
            else:
                in_ml = py_ml is not None
                if not is_blank_or_comment or py_ml is not None:
                    py_ml = scan_triple_state(body, py_ml)
                result.append(LineInfo(idx, line_no, body, nl, "python", in_ml))
                continue

        # Script context.
        if script_ml is not None:
            result.append(LineInfo(idx, line_no, body, nl, "script", True))
            script_ml = scan_triple_state(body, script_ml)
            continue

        header = PYTHON_HEADER_RE.match(stripped)
        if header and not is_blank_or_comment:
            py_col = indent_width(body)
            py_ml = scan_triple_state(body[header.end():], None)
            result.append(LineInfo(idx, line_no, body, nl, "python", py_ml is not None))
            continue

        # Inline Python one-liners ($ ...) are script statements with Python payload;
        # never let quotes inside them toggle script multiline string tracking.
        in_ml = False
        if not stripped.startswith("$"):
            script_ml = scan_triple_state(body, None)
        result.append(LineInfo(idx, line_no, body, nl, "script", in_ml))

    return result


def extract_python_block_spans(text: str) -> list[tuple[int, str]]:
    """Extract (physical 1-based start line, dedented code) for Python blocks."""
    lines = classify_lines(text)
    blocks: list[tuple[int, list[str]]] = []
    current: list[str] | None = None
    start_line = 1
    for info in lines:
        if info.kind == "python":
            if current is None:
                # Skip the `init ... python:` header itself (not valid Python).
                stripped = info.body.lstrip(" \t")
                header = PYTHON_HEADER_RE.match(stripped)
                if header and not info.in_multiline:
                    current = []
                    continue
                current = []
            start_line = info.line_no - len(current)
            current.append(info.body)
        else:
            if current:
                blocks.append((start_line, current))
                current = None
    if current:
        blocks.append((start_line, current))
    return [(start_line, textwrap.dedent("\n".join(block))) for start_line, block in blocks]


def extract_python_blocks(text: str) -> list[str]:
    """Extract dedented Python source blocks for non-executing AST analysis."""
    return [code for _line, code in extract_python_block_spans(text)]


_INLINE_PY_RE = re.compile(r"^(?:define|default)\s+[^\s=]+\s*=\s*(.+)$")


def extract_inline_python_expressions(text: str) -> list[tuple[int, str]]:
    """Extract (line_no, Python code) for `$ ...` and `define`/`default` RHS lines."""
    out: list[tuple[int, str]] = []
    for info in classify_lines(text):
        if info.kind != "script" or info.in_multiline:
            continue
        stripped = info.body.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("$"):
            code = stripped[1:].strip()
            if code:
                out.append((info.line_no, code))
            continue
        match = _INLINE_PY_RE.match(stripped)
        if match:
            out.append((info.line_no, match.group(1).strip()))
    return out
