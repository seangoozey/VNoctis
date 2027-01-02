"""Engine-derived pre-parse script normalizer (Ren'Py .rpy/.rpym text only).

Derives rules from renpy/lexer.py and renpy/parser.py semantics:
- `Lexer` matches at cursor `self.pos` on line text; `simple_expression()` tries
  `python_string()` before `name()`, so Character speakers named `ru`, `fr`, `f`
  adjacent to a quote collide with widened `[urfURF]*` string prefixes on >=7.6.
- `expect_block()` checks `if not self.subblock` (blank and comment-only lines
  are skipped by `list_logical_lines` `ignore_regex` before `group_logical_lines`).
  Only `show` and `scene` have an optional `l.match(':')` colon with a valid
  colon-less `else:` branch on both old and new engines. `image` requires `=`
  when colon is absent; `if`/`transform`/`python`/`menu` items use `require(':')`.

Invariants:
- Never executes imported code.
- Never changes physical line count, line endings, or leading indentation.
- Never rewrites Python blocks or inline Python one-liners (`$ ...`).
- Idempotent; detaches symlinks and removes stale companion `.rpyc` on write.
"""

from __future__ import annotations

import ast
import os
import re
from dataclasses import dataclass
from pathlib import Path

from script_blocks import (
    LineInfo,
    classify_lines,
    extract_python_blocks,
    indent_width,
)

NORMALIZER_VERSION = 1
PASS_NAME = "pre-parse-script-normalizer"

SOURCE_PROFILES = (
    "py2-7.0-7.4",
    "py2-7.5",
    "py2-7.6-7.8",
    "py3-8.x",
    "unknown",
)

# Engine `lexer.py` KEYWORDS plus Python/Ren'Py statement keywords that can never
# be Character speaker names in say position.
RESERVED_SPEAKER_WORDS = frozenset({
    "as", "if", "in", "return", "with", "while", "behind", "at", "onlayer",
    "zorder", "transform", "show", "scene", "hide", "image", "init", "python",
    "early", "define", "default", "label", "menu", "call", "jump", "pass",
    "screen", "style", "play", "stop", "queue", "voice", "nvl", "window",
    "expression", "testcase", "translate", "old", "new", "rpy", "monologue",
    "True", "False", "None", "and", "or", "not", "is", "for", "else", "elif",
})

RULE_SPEAKER = "N1-SPEAKER-SEPARATION"
RULE_COLON = "N2-EMPTY-SHOW-SCENE-COLON"

ADJACENT_SPEAKER_RE = re.compile(r'^([ \t]*)([A-Za-z_]\w*)("""|\'\'\'|"|\'|`)')
SAY_HEAD_RE = re.compile(r"^([ \t]*)(show|scene)[ \t]+(.+)$")
DEF_ASSIGN_RE = re.compile(r"^([ \t]*)(?:define|default)\s+([A-Za-z_]\w*)\s*=\s*(.+)$")
CLASS_DEF_FALLBACK_RE = re.compile(r"^\s*class\s+([A-Za-z_]\w*)\s*\(([^)]*)\)")


@dataclass(frozen=True)
class Rewrite:
    line: int
    rule: str
    subject: str


@dataclass(frozen=True)
class NormalizeResult:
    text: str
    rewrites: list[Rewrite]


def source_profile_for_engine(engine_version: str | None) -> str:
    """Map bundled engine version string to canonical source profile."""
    if not engine_version:
        return "unknown"
    match = re.match(r"\s*(\d+)\.(\d+)(?:\.(\d+))?", str(engine_version))
    if not match:
        return "unknown"
    major, minor = int(match.group(1)), int(match.group(2))
    if major < 7:
        return "py2-7.0-7.4" if major == 7 else "unknown"
    if major == 7 and minor < 5:
        return "py2-7.0-7.4"
    if major == 7 and minor == 5:
        return "py2-7.5"
    if major == 7:
        return "py2-7.6-7.8"
    if major >= 8:
        return "py3-8.x"
    return "unknown"


def _func_is_character(func: ast.AST, char_classes: set[str]) -> bool:
    if isinstance(func, ast.Name):
        return func.id == "Character" or func.id in char_classes
    if isinstance(func, ast.Attribute):
        return func.attr == "Character"
    return False


def _call_is_character(node: ast.AST, char_classes: set[str], speakers: set[str]) -> bool:
    if not isinstance(node, ast.Call):
        return False
    if _func_is_character(node.func, char_classes):
        return True
    # Alias to known character constructor or factory wrapper? Keep conservative:
    # only direct Character calls or direct calls of known character subclasses.
    return False


def discover_speakers_from_texts(texts: dict[str, str]) -> frozenset[str]:
    """Discover Character speaker variable names without executing game code."""
    char_classes: set[str] = set()
    python_blocks: list[str] = []
    for text in texts.values():
        python_blocks.extend(extract_python_blocks(text))

    # Pass 1: character subclasses defined in Python blocks (AST + token fallback).
    for block_src in python_blocks:
        try:
            tree = ast.parse(block_src)
        except (SyntaxError, ValueError):
            for line in block_src.splitlines():
                m = CLASS_DEF_FALLBACK_RE.match(line)
                if m:
                    bases = [b.strip() for b in m.group(2).split(",")]
                    if "Character" in bases or any(b in char_classes for b in bases):
                        char_classes.add(m.group(1))
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.ClassDef):
                base_names = set()
                for base in node.bases:
                    if isinstance(base, ast.Name):
                        base_names.add(base.id)
                    elif isinstance(base, ast.Attribute):
                        base_names.add(base.attr)
                if "Character" in base_names or (base_names & char_classes):
                    char_classes.add(node.name)

    # Pass 2: collect variable -> RHS AST mapping from Python and define/default lines.
    rhs_by_var: dict[str, ast.AST] = {}

    for block_src in python_blocks:
        try:
            tree = ast.parse(block_src)
        except (SyntaxError, ValueError):
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                var = node.targets[0].id
                if var not in RESERVED_SPEAKER_WORDS:
                    rhs_by_var[var] = node.value

    for text in texts.values():
        for info in classify_lines(text):
            if info.kind != "script" or info.in_multiline:
                continue
            m = DEF_ASSIGN_RE.match(info.body)
            if not m:
                continue
            name, rhs = m.group(2), m.group(3).strip()
            if name in RESERVED_SPEAKER_WORDS:
                continue
            expr = None
            for candidate_src in (rhs, rhs[:rhs.rfind(" #")] if " #" in rhs else ""):
                if not candidate_src.strip():
                    continue
                try:
                    expr = ast.parse(candidate_src, mode="eval").body
                    break
                except (SyntaxError, ValueError):
                    continue
            if expr is not None:
                rhs_by_var[name] = expr

    speakers: set[str] = set()
    changed = True
    while changed:
        changed = False
        for name, node in rhs_by_var.items():
            if name in speakers:
                continue
            if _call_is_character(node, char_classes, speakers):
                speakers.add(name)
                changed = True
            elif isinstance(node, ast.Name) and node.id in speakers:
                speakers.add(name)
                changed = True

    return frozenset(speakers)


def _is_empty_block(lines: list[LineInfo], idx: int) -> bool:
    """Check whether statement line has no non-blank, non-comment indented block.

    Mirrors `list_logical_lines` `ignore_regex` (skips blank lines, comment-only
    lines, and backslash-only lines) and `group_logical_lines` indent grouping.
    """
    cur_indent = indent_width(lines[idx].body)
    for j in range(idx + 1, len(lines)):
        nxt = lines[j]
        stripped = nxt.body.lstrip(" \t")
        if not stripped or stripped.startswith("#"):
            continue
        return indent_width(nxt.body) <= cur_indent
    return True


def _rewrite_colon_line(body: str, keyword: str) -> str | None:
    """Return colon-stripped line body for empty show/scene, or None if no match."""
    colon_pos = body.rfind(":")
    if colon_pos < 0:
        return None
    prefix = body[:colon_pos]
    suffix = body[colon_pos + 1:]
    # Only whitespace and an optional trailing # comment may follow the colon.
    stripped_suffix = suffix.strip()
    if stripped_suffix and not stripped_suffix.startswith("#"):
        return None
    # No '#' inside prefix (never treat a colon inside a trailing comment as block colon).
    if "#" in prefix:
        return None

    m = SAY_HEAD_RE.match(prefix)
    if not m or m.group(2) != keyword:
        return None
    spec = m.group(3).strip()
    if not spec:
        # Bare `show:` / `scene:` (no image spec) is excluded.
        return None
    if keyword == "show" and (spec == "screen" or spec.startswith("screen ")
                              or spec.startswith("screen\t") or spec == "layer"
                              or spec.startswith("layer ") or spec.startswith("layer\t")):
        return None

    trimmed_prefix = prefix.rstrip(" \t")
    if stripped_suffix:
        # Preserve trailing comment cleanly after removing colon.
        comment_text = stripped_suffix
        return f"{trimmed_prefix}  {comment_text}"
    return trimmed_prefix


def normalize_script_text(
    text: str,
    speakers: frozenset[str] | set[str],
    *,
    mode: str = "all-defined-speakers",
    collision_pattern: str = r"[uUrRfF]+",
    enable_colon_rule: bool = True,
) -> NormalizeResult:
    """Apply N1 speaker spacing and N2 empty show/scene colon removal.

    Pure function: no filesystem access, never modifies Python lines, preserves
    exact newline terminators (CRLF vs LF vs unterminated EOF) and indentation.
    """
    if mode not in ("all-defined-speakers", "collisions-only"):
        raise ValueError(f"Unknown normalization mode: {mode}")

    speakers_set = frozenset(speakers) - RESERVED_SPEAKER_WORDS
    collision_re = re.compile(collision_pattern + r"\Z")
    lines = classify_lines(text)
    out_bodies: list[str] = []
    rewrites: list[Rewrite] = []

    for idx, info in enumerate(lines):
        body = info.body
        if info.kind == "script":
            # Never rewrite inside an ongoing multiline script string; header line
            # starting it is evaluated normally (and preserves its triple state).
            if not info.in_multiline:
                m = ADJACENT_SPEAKER_RE.match(body)
                if m and m.group(2) in speakers_set:
                    speaker = m.group(2)
                    if mode == "all-defined-speakers" or collision_re.match(speaker):
                        new_body = f"{m.group(1)}{speaker} {m.group(3)}" + body[m.end():]
                        rewrites.append(Rewrite(info.line_no, RULE_SPEAKER, speaker))
                        out_bodies.append(new_body)
                        continue

                if enable_colon_rule:
                    head = SAY_HEAD_RE.match(body)
                    if head and head.group(2) in ("show", "scene"):
                        if _is_empty_block(lines, idx):
                            new_body = _rewrite_colon_line(body, head.group(2))
                            if new_body is not None and new_body != body:
                                rewrites.append(Rewrite(info.line_no, RULE_COLON, head.group(2)))
                                out_bodies.append(new_body)
                                continue

        out_bodies.append(body)

    # Reconstruct using exact original per-line terminators (never normalize CRLF -> LF).
    new_text = "".join(b + info.newline for b, info in zip(out_bodies, lines))
    return NormalizeResult(new_text, rewrites)


def normalize_game_overlay(
    game_dir: str | Path,
    *,
    mode: str = "all-defined-speakers",
    source_profile: str = "unknown",
    enable_colon_rule: bool = True,
) -> dict:
    """Normalize .rpy/.rpym files in an owned disposable overlay's game directory."""
    root = Path(game_dir)
    files = sorted(set(root.rglob("*.rpy")) | set(root.rglob("*.rpym")))
    texts: dict[str, str] = {}
    raw_map: dict[Path, bytes] = {}
    for p in files:
        raw = p.read_bytes()
        raw_map[p] = raw
        encoding = "utf-8-sig" if raw.startswith(b"\xef\xbb\xbf") else "utf-8"
        texts[str(p)] = raw.decode(encoding)

    speakers = discover_speakers_from_texts(texts)
    file_entries = []
    by_rule: dict[str, int] = {RULE_SPEAKER: 0, RULE_COLON: 0}
    total = 0

    for p in files:
        raw = raw_map[p]
        bom = raw.startswith(b"\xef\xbb\xbf")
        encoding = "utf-8-sig" if bom else "utf-8"
        text = raw.decode("utf-8-sig" if bom else "utf-8")
        result = normalize_script_text(
            text, speakers, mode=mode, enable_colon_rule=enable_colon_rule
        )
        if result.rewrites:
            out_bytes = (b"\xef\xbb\xbf" if bom else b"") + result.text.encode("utf-8")
            # Atomic replace: replaces directory entry without following symlinks
            # and breaks hardlink sharing so imported source inodes are never written.
            tmp = p.with_name(p.name + ".vnm-normalize.tmp")
            try:
                tmp.write_bytes(out_bytes)
                os.replace(tmp, p)
            finally:
                if tmp.exists():
                    tmp.unlink()
            rpyc = p.with_suffix(".rpyc")
            if rpyc.is_symlink() or rpyc.exists():
                rpyc.unlink()

            rules_map: dict[str, list[int]] = {}
            for r in result.rewrites:
                rules_map.setdefault(r.rule, []).append(r.line)
                by_rule[r.rule] = by_rule.get(r.rule, 0) + 1
            total += len(result.rewrites)
            file_entries.append({
                "file": p.relative_to(root).as_posix(),
                "rewriteCount": len(result.rewrites),
                "rules": rules_map,
            })

    return {
        "normalizerVersion": NORMALIZER_VERSION,
        "pass": PASS_NAME,
        "mode": mode,
        "sourceProfile": source_profile,
        "speakersDiscovered": len(speakers),
        "totalRewrites": total,
        "filesRewritten": len(file_entries),
        "byRule": {k: v for k, v in by_rule.items() if v},
        "files": file_entries,
    }
