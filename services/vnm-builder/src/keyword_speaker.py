"""Detect Ren'Py speaker names that collide with Python keywords in .rpy source.

Games occasionally define characters with Python-keyword variable names (for
example `define class = Character(...)` followed by `class "dialogue"`). On
Python 3 `compile('class', ..., 'eval')` fails with SyntaxError, and Ren'Py 8.6's
strict expression precompile surfaces that SyntaxError at script-load time even
though speaker resolution is a store-dict lookup. Older hosts (8.5.2 and earlier)
ignore precompile errors for say speakers and run such scripts unchanged.

Pure token analysis only: no Ren'Py parser/runtime imports and no game code runs.
"""

from __future__ import annotations

import io
import keyword
import re
import tokenize

# Ren'Py statement keywords that are also Python keywords — never say speakers.
RENPY_STATEMENT_KEYWORD_EXCLUSIONS = frozenset({
    "if", "elif", "while", "return", "pass", "with",
})

_DEFINE_RE = re.compile(r"^[ \t]*(?:define|default)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=", re.MULTILINE)
_ASSIGN_RE = re.compile(r"^[ \t]*([A-Za-z_][A-Za-z0-9_]*)\s*=", re.MULTILINE)
_LAYOUT_TOKENS = frozenset({tokenize.NEWLINE, tokenize.NL, tokenize.INDENT, tokenize.DEDENT})
_SKIP_TOKENS = frozenset({tokenize.COMMENT, tokenize.NL, tokenize.INDENT, tokenize.DEDENT, tokenize.ENCODING})


def _defined_names(rpy_texts: dict[str, str]) -> set[str]:
    names: set[str] = set()
    for text in rpy_texts.values():
        if not text:
            continue
        names.update(m.group(1) for m in _DEFINE_RE.finditer(text))
        # Catch plain store assignments (e.g. `class = Character(...)`) outside
        # Ren'Py `define`/`default` as well; keyword filter is applied separately.
        names.update(m.group(1) for m in _ASSIGN_RE.finditer(text))
    return names & (set(keyword.kwlist) - RENPY_STATEMENT_KEYWORD_EXCLUSIONS)


def scan_keyword_speaker_usage(rpy_texts: dict[str, str], max_examples: int = 6) -> dict:
    """Return count/names/examples of `<python-keyword> "<string>"` say speakers."""
    keyword_names = _defined_names(rpy_texts)
    total = 0
    per_name: dict[str, int] = {}
    examples: list[str] = []

    if keyword_names:
        for path, text in sorted(rpy_texts.items()):
            if not text:
                continue
            expect_stmt_start = True
            pending_keyword: str | None = None
            pending_line = 0
            try:
                tokens = tokenize.generate_tokens(io.StringIO(text).readline)
                for tok in tokens:
                    ttype, tstr = tok.type, tok.string
                    if ttype in _SKIP_TOKENS or ttype == tokenize.ENDMARKER:
                        continue
                    if expect_stmt_start:
                        expect_stmt_start = False
                        if ttype == tokenize.NAME and tstr in keyword_names:
                            pending_keyword = tstr
                            pending_line = tok.start[0]
                        continue
                    if pending_keyword is not None:
                        if ttype == tokenize.STRING:
                            total += 1
                            per_name[pending_keyword] = per_name.get(pending_keyword, 0) + 1
                            if len(examples) < max_examples:
                                examples.append(f"{path}:{pending_line}: {pending_keyword} (string say)")
                        # Only counts as a say when the very next token is a string.
                        pending_keyword = None
                    if ttype == tokenize.NEWLINE:
                        expect_stmt_start = True
            except (tokenize.TokenError, IndentationError, SyntaxError, ValueError):
                # Tokens yielded before malformed syntax were already inspected.
                continue

    return {
        "rpyFilesChecked": len(rpy_texts),
        "keywordSpeakerCount": total,
        "names": sorted(per_name.keys()),
        "nameCounts": dict(sorted(per_name.items())),
        "examples": examples,
    }
