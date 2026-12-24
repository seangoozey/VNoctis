"""Pure-Python port of Ren'Py's progressive_download.txt rule matching."""

from __future__ import annotations

import re

DEFAULT_PROGRESSIVE_RULES = (
    "# RenPyWeb progressive download rules - first match applies\n"
    "# '+' = progressive download, '-' = keep in game.data (default)\n"
    "# See https://www.renpy.org/doc/html/build.html"
    "#classifying-and-ignoring-files for matching\n"
    "#\n"
    "# +/- type path\n"
    "- image game/gui/**\n"
    "+ image game/**\n"
    "+ music game/audio/**\n"
    "+ music game/music/**\n"
    "+ voice game/voice/**\n"
)

_RULE_TYPES = {"image", "music", "voice"}


def compile_match(pattern: str) -> re.Pattern:
    """Compile a Ren'Py distribute pattern (same rules as distribute.compile_match)."""
    regexp = ""
    index = 0
    while index < len(pattern):
        if pattern.startswith("**", index):
            regexp += r".*"
            index += 2
        elif pattern[index] == "*":
            regexp += r"[^/]*/?"
            index += 1
        elif pattern[index] == "[":
            regexp += "["
            index += 1
            while index < len(pattern) and pattern[index] != "]":
                regexp += pattern[index]
                index += 1
            if index < len(pattern):
                index += 1
            regexp += "]"
        else:
            regexp += re.escape(pattern[index])
            index += 1
    regexp += "$"
    try:
        return re.compile(regexp, re.I)
    except re.error:
        return re.compile(re.escape(pattern) + "$", re.I)


def progressive_match(path: str, pattern: str) -> bool:
    """Match path (project-relative, e.g. game/images/a.png) like distribute.match."""
    regexp = compile_match(pattern)
    normalized = path.replace("\\", "/")
    return bool(regexp.match(normalized) or regexp.match("/" + normalized))


def parse_progressive_rules(text: str) -> tuple[list[tuple[bool, str, str]], int]:
    """Return ([(is_progressive, type, pattern)], invalid_rule_count)."""
    rules: list[tuple[bool, str, str]] = []
    invalid = 0
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(None, 2)
        if len(parts) != 3 or parts[0] not in ("+", "-") or parts[1] not in _RULE_TYPES:
            invalid += 1
            continue
        rules.append((parts[0] == "+", parts[1], parts[2].strip()))
    return rules, invalid


def filters_match(rules: list[tuple[bool, str, str]], path: str, path_type: str) -> bool:
    """First matching rule wins; unmatched files stay in game.data."""
    for is_progressive, rule_type, pattern in rules:
        if rule_type == path_type and progressive_match(path, pattern):
            return is_progressive
    return False
