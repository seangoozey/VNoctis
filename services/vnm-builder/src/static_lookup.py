"""Static `Movie(play=)` lookup and `renpy.X.Y` host symbol cross-check helpers.

Non-executing, pure/static analysis used by preflight. Never reads or modifies
game sources outside caller-supplied strings and the host SDK `renpy/` tree.
"""

from __future__ import annotations

import ast
from bisect import bisect_right
from pathlib import Path
import re
from typing import Any

from config_profile import _resolve_rel_with_map, build_lower_file_map, clean_prefix_list

_MOVIE_CALL_RE = re.compile(r"\b(renpy\.movie_cutscene|movie_cutscene|Movie)\s*\(")
_SEARCH_PREFIX_ASSIGN_RE = re.compile(r"(?:renpy\.)?config\.search_prefixes\s*=(?!=)\s*(\[.*\])")
_INTERPOLATION_RE = re.compile(r"\[[^\]]*\]|\$\w+|\{[^}]*\}")
# Require at least `renpy.<module>.<attr>` (>=2 dotted segments after `renpy`) and
# never match a `renpy.*` substring inside a URL host (`www.renpy.org`, `https://renpy...`).
_RENPY_REF_RE = re.compile(r"(?<![\w/.])renpy(?:\.[A-Za-z_]\w*){2,4}\b")

MAX_LITERAL_EXAMPLES = 25
MAX_COLLISION_SAMPLES = 10
MAX_SYMBOL_EXAMPLES = 25


def _strip_line_comment(line: str) -> str:
    quote: str | None = None
    escaped = False
    for i, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and quote:
            escaped = True
            continue
        if quote:
            if ch == quote:
                quote = None
            continue
        if ch in ("'", '"'):
            quote = ch
            continue
        if ch == "#":
            return line[:i]
    return line


def _call_snippet(text: str, open_paren_idx: int, max_chars: int = 800) -> str:
    depth = 0
    quote: str | None = None
    escaped = False
    end = min(len(text), open_paren_idx + max_chars)
    for i in range(open_paren_idx, end):
        ch = text[i]
        if escaped:
            escaped = False
            continue
        if ch == "\\" and quote:
            escaped = True
            continue
        if quote:
            if ch == quote:
                quote = None
            continue
        if ch in ("'", '"'):
            quote = ch
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return text[open_paren_idx:i + 1]
    return text[open_paren_idx:end]


def _line_offsets(text: str) -> list[int]:
    offsets = [0]
    for line in text.splitlines(keepends=True):
        offsets.append(offsets[-1] + len(line))
    return offsets


def extract_movie_play_literals(analysis_rpy: dict[str, str]) -> list[dict[str, Any]]:
    """Extract literal `play=` / `filename=` / first positional strings from Movie calls."""
    results: list[dict[str, Any]] = []
    seen: set[tuple[str, int, str, str]] = set()
    for path in sorted(analysis_rpy):
        # Strip comments so commented-out Movie(...) examples never count as references.
        text = "\n".join(_strip_line_comment(line) for line in analysis_rpy[path].splitlines())
        offsets = _line_offsets(text)
        for m in _MOVIE_CALL_RE.finditer(text):
            raw_name = m.group(1)
            kind = "Movie" if raw_name == "Movie" else "movie_cutscene"
            snippet = _call_snippet(text, m.end() - 1)
            inner = snippet[1:-1] if snippet.endswith(")") else snippet[1:]
            clean = "\n".join(_strip_line_comment(line) for line in inner.splitlines())
            value = None
            kw = re.search(r"(?<![A-Za-z0-9_])(?:play|filename)\s*=\s*([\"'])([^\"'\n]+)\1", clean)
            if kw:
                value = kw.group(2)
            else:
                pos = re.match(r"\s*([\"'])([^\"'\n]+)\1", clean)
                if pos:
                    value = pos.group(2)
            if not value:
                continue
            line_no = bisect_right(offsets, m.start())
            key = (path, line_no, kind, value)
            if key not in seen:
                seen.add(key)
                results.append({"file": path, "line": line_no, "kind": kind, "value": value})
    return results


def _is_static_local_value(value: str) -> str | None:
    """Normalize a literal path to game-relative `rel` if statically resolvable, else None."""
    if value.lower().startswith(("http://", "https://", "file://")) or _INTERPOLATION_RE.search(value):
        return None
    clean = value.replace("\\", "/").lstrip("/")
    if clean.startswith("game/"):
        clean = clean[len("game/"):]
    return clean or None


def analyze_movie_literals(
    movie_literals: list[dict[str, Any]],
    effective_prefixes: list[str],
    game_files: Any,
) -> dict[str, Any]:
    lower_map = build_lower_file_map(game_files)
    unresolved_examples: list[dict[str, Any]] = []
    ambiguous_examples: list[dict[str, Any]] = []
    resolved = 0
    unresolved_count = 0
    dynamic_skipped = 0
    ambiguous_count = 0

    for item in movie_literals:
        value = item["value"]
        if item["kind"] == "Movie":
            # Movie.any_loadable strips `<...>` prefix and checks directory="audio".
            tag = re.match(r"<.*>(.*)$", value)
            if tag:
                value = tag.group(1)
        clean = _is_static_local_value(value)
        if clean is None:
            dynamic_skipped += 1
            continue
        prefixes = list(effective_prefixes) + (["audio/"] if item["kind"] == "Movie" else [])
        resolved_to = _resolve_rel_with_map(clean, prefixes, lower_map)
        if resolved_to is None:
            unresolved_count += 1
            if len(unresolved_examples) < MAX_LITERAL_EXAMPLES:
                unresolved_examples.append({
                    "file": item["file"],
                    "line": item["line"],
                    "kind": item["kind"],
                    "value": item["value"],
                })
            continue
        resolved += 1
        matches = list(dict.fromkeys(r for r in (_resolve_rel_with_map(clean, [pfx], lower_map) for pfx in prefixes) if r is not None))
        if len(matches) > 1:
            ambiguous_count += 1
            if len(ambiguous_examples) < MAX_COLLISION_SAMPLES:
                ambiguous_examples.append({"value": item["value"], "resolvedTo": resolved_to, "candidates": matches})

    return {
        "status": "checked",
        "effectivePrefixes": list(effective_prefixes),
        "literalCount": len(movie_literals),
        "dynamicSkippedCount": dynamic_skipped,
        "resolvedCount": resolved,
        "unresolvedCount": unresolved_count,
        "unresolvedExamples": unresolved_examples,
        "ambiguousCount": ambiguous_count,
        "ambiguousExamples": ambiguous_examples,
        "note": "Static literal resolution using Ren'py loader lower_map case handling and Movie audio/ fallback; dynamic expressions and .rpyc-only calls are not simulated.",
    }


def extract_script_search_prefixes(analysis_rpy: dict[str, str]) -> dict[str, Any]:
    """Find explicit literal `config.search_prefixes = [...]` assignments in game scripts."""
    found_prefixes: list[str] | None = None
    origin: str | None = None
    count = 0
    for path in sorted(analysis_rpy):
        for line_no, raw_line in enumerate(analysis_rpy[path].splitlines(), 1):
            m = _SEARCH_PREFIX_ASSIGN_RE.search(_strip_line_comment(raw_line))
            if not m:
                continue
            try:
                value = ast.literal_eval(m.group(1))
            except (ValueError, SyntaxError):
                continue
            prefixes = clean_prefix_list(value)
            if prefixes is None:
                continue
            count += 1
            found_prefixes = prefixes
            origin = f"{path}:{line_no}"
    return {"prefixes": found_prefixes, "origin": origin, "assignmentCount": count}


# ── Host SDK `renpy.*` symbol index ───────────────────────────

_SYMBOL_INDEX_CACHE: dict[tuple[str, int, int], dict[str, Any]] = {}


def _target_names(target: ast.AST) -> set[str]:
    if isinstance(target, ast.Name):
        return {target.id}
    if isinstance(target, (ast.Tuple, ast.List)):
        out: set[str] = set()
        for elt in target.elts:
            out |= _target_names(elt)
        return out
    return set()


def _resolve_import_module(
    module_name: str, package_inits: set[str], level: int, target: str | None
) -> str:
    if level == 0:
        # Absolute import: `from pkg.mod import *` -> target is `pkg.mod`.
        return target or ""
    parts = module_name.split(".")
    # Relative imports anchor inside the containing package.
    if module_name not in package_inits:
        parts = parts[:-1]
    drop = level - 1
    if drop > 0:
        parts = parts[:max(0, len(parts) - drop)]
    base = ".".join(parts)
    if target:
        return f"{base}.{target}" if base else target
    return base


def _names_in_body(
    body: list[ast.stmt], module_name: str, package_inits: set[str]
) -> tuple[set[str], set[str]]:
    names: set[str] = set()
    wildcards: set[str] = set()
    for node in body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                names |= _target_names(target)
        elif isinstance(node, (ast.AnnAssign, ast.AugAssign)):
            names |= _target_names(node.target)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                names.add(alias.asname or alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom):
            if any(alias.name == "*" for alias in node.names):
                resolved_mod = _resolve_import_module(module_name, package_inits, node.level, node.module)
                if resolved_mod:
                    wildcards.add(resolved_mod)
            for alias in node.names:
                if alias.name != "*":
                    names.add(alias.asname or alias.name)
        elif isinstance(node, ast.If):
            n1, w1 = _names_in_body(node.body, module_name, package_inits)
            n2, w2 = _names_in_body(node.orelse, module_name, package_inits)
            names |= n1 | n2
            wildcards |= w1 | w2
        elif isinstance(node, ast.Try):
            n1, w1 = _names_in_body(node.body, module_name, package_inits)
            n2, w2 = _names_in_body(node.orelse, module_name, package_inits)
            n3, w3 = _names_in_body(node.finalbody, module_name, package_inits)
            names |= n1 | n2 | n3
            wildcards |= w1 | w2 | w3
            for handler in node.handlers:
                if handler.name:
                    names.add(handler.name)
                nh, wh = _names_in_body(handler.body, module_name, package_inits)
                names |= nh
                wildcards |= wh
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                if item.optional_vars is not None:
                    names |= _target_names(item.optional_vars)
            nb, wb = _names_in_body(node.body, module_name, package_inits)
            names |= nb
            wildcards |= wb
    return names, wildcards


def _extension_module_name(path: Path) -> str:
    stem = path.name
    first_dot = stem.find(".")
    if first_dot != -1:
        stem = stem[:first_dot]
    return stem


def build_host_symbol_index(renpy_dir: str | Path) -> dict[str, Any]:
    root = Path(renpy_dir).resolve()
    py_files = sorted(p for p in root.rglob("*.py") if "__pycache__" not in p.parts)
    ext_files = sorted(
        p for ext in ("*.so", "*.pyd") for p in root.rglob(ext)
        if "__pycache__" not in p.parts
    )
    max_mtime = 0
    for p in py_files:
        try:
            max_mtime = max(max_mtime, p.stat().st_mtime_ns)
        except OSError:
            pass
    key = (str(root), len(py_files) + len(ext_files), max_mtime)
    cached = _SYMBOL_INDEX_CACHE.get(key)
    if cached is not None:
        return cached

    sdk_root = root.parent
    packages: set[str] = set()
    package_inits: set[str] = set()
    for path in py_files:
        parts = list(path.relative_to(sdk_root).with_suffix("").parts)
        if parts[-1] == "__init__":
            parts = parts[:-1]
            package_inits.add(".".join(parts))
        for i in range(1, len(parts) + 1):
            packages.add(".".join(parts[:i]))

    modules: dict[str, set[str]] = {}
    wildcard_deps: dict[str, set[str]] = {}
    unparsed: set[str] = set()
    extensions: set[str] = set()

    for path in py_files:
        parts = list(path.relative_to(sdk_root).with_suffix("").parts)
        if parts[-1] == "__init__":
            parts = parts[:-1]
        module_name = ".".join(parts)
        try:
            tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"), filename=str(path))
        except SyntaxError:
            unparsed.add(module_name)
            modules[module_name] = set()
            continue
        names, wildcards = _names_in_body(tree.body, module_name, package_inits)
        modules[module_name] = names
        wildcard_deps[module_name] = wildcards

    for path in ext_files:
        rel = path.relative_to(sdk_root)
        stem = _extension_module_name(path)
        mod = ".".join([*rel.parent.parts, stem])
        extensions.add(mod)
        extensions.add(stem)
        bits = mod.split(".")
        for i in range(1, len(bits)):
            packages.add(".".join(bits[:i]))

    # Propagate `from X import *` public exports (Ren'Py populates namespaces this way).
    for _ in range(12):
        changed = False
        for mod, deps in wildcard_deps.items():
            dest = modules.setdefault(mod, set())
            for dep in deps:
                for name in modules.get(dep, set()):
                    if not name.startswith("_") and name not in dest:
                        dest.add(name)
                        changed = True
        if not changed:
            break

    # Modules wildcard-importing from C-extension or unparsed modules cannot have
    # their exported attribute set known statically (e.g. renpy/pygame from pygame_sdl2).
    opaque: set[str] = set(unparsed) | set(extensions)
    for _ in range(12):
        changed = False
        for mod, deps in wildcard_deps.items():
            if mod not in opaque and any(dep not in modules or dep in opaque for dep in deps):
                opaque.add(mod)
                changed = True
        if not changed:
            break

    # Expose submodule names as attributes of their parent package namespace.
    all_known_modules = set(modules.keys()) | extensions | packages
    for mod in all_known_modules:
        bits = mod.split(".")
        if len(bits) >= 2:
            parent = ".".join(bits[:-1])
            modules.setdefault(parent, set()).add(bits[-1])
    for pkg in packages:
        modules.setdefault(pkg, set())

    index = {
        "modules": modules,
        "unparsed": unparsed,
        "extensions": extensions,
        "opaque": opaque,
        "packages": packages,
        "stats": {
            "pythonModules": len(py_files),
            "unparsedModules": len(unparsed),
            "extensionModules": len(extensions),
        },
    }
    if len(_SYMBOL_INDEX_CACHE) >= 8:
        _SYMBOL_INDEX_CACHE.clear()
    _SYMBOL_INDEX_CACHE[key] = index
    return index


def _classify_symbol(symbol: str, index: dict[str, Any]) -> tuple[str, str] | None:
    """Return (missing_prefix, confidence) for `renpy.<module>.<attr>` style refs.

    Only checks attributes on indexed host `.py` modules/packages. Bare root
    attributes and deeper instance/object attributes are skipped because Ren'Py
    namespaces are dynamically populated at runtime.
    """
    parts = symbol.split(".")
    modules: dict[str, set[str]] = index["modules"]
    unparsed: set[str] = index["unparsed"]
    extensions: set[str] = index["extensions"]
    opaque: set[str] = index["opaque"]
    packages: set[str] = index["packages"]

    cur = "renpy"
    for i, seg in enumerate(parts[1:], start=1):
        # `renpy.config` is a dynamic settings bag populated from renpy/common/*.rpy
        # and game scripts; its static `config.py` assignments are only a subset.
        if cur in unparsed or cur in extensions or cur in opaque or cur == "renpy.config":
            return None
        full_mod = f"{cur}.{seg}"
        is_module = full_mod in modules or full_mod in packages or full_mod in extensions
        names = modules.get(cur)
        if is_module:
            cur = full_mod
            continue
        if i < 2:
            # First segment not a module: root attribute (`renpy.X`) not checked.
            return None
        if names is not None and seg in names:
            # Plain attribute on module; don't pretend to verify object children.
            return None
        confidence = "high" if names is not None and len(names) >= 15 else "medium"
        missing = ".".join(parts[:i + 1])
        return missing, confidence
    return None


def cross_check_renpy_symbols(analysis_rpy: dict[str, str], symbol_index: dict[str, Any] | None) -> dict[str, Any]:
    if symbol_index is None:
        return {
            "status": "skipped-host-sdk-not-cached",
            "referencesChecked": 0,
            "missingSymbolCount": 0,
            "missingReferenceCount": 0,
            "examples": [],
            "note": "Host SDK renpy/ tree is not cached on this server; rescan after the SDK download job completes.",
        }

    missing_examples: list[dict[str, Any]] = []
    missing_symbols: set[str] = set()
    verdict_cache: dict[str, tuple[str, str] | None] = {}
    checked = 0
    high_conf_missing_refs = 0

    for path in sorted(analysis_rpy):
        if not path.lower().endswith(".rpy"):
            continue
        text = "\n".join(_strip_line_comment(line) for line in analysis_rpy[path].splitlines())
        offsets = _line_offsets(text)
        for m in _RENPY_REF_RE.finditer(text):
            symbol = m.group(0)
            if symbol not in verdict_cache:
                verdict_cache[symbol] = _classify_symbol(symbol, symbol_index)
            verdict = verdict_cache[symbol]
            checked += 1
            if verdict is None or verdict[1] != "high":
                continue
            missing_prefix = verdict[0]
            high_conf_missing_refs += 1
            missing_symbols.add(missing_prefix)
            if len(missing_examples) < MAX_SYMBOL_EXAMPLES:
                line_no = bisect_right(offsets, m.start())
                missing_examples.append({
                    "file": path,
                    "line": line_no,
                    "symbol": symbol,
                    "missingPrefix": missing_prefix,
                    "confidence": verdict[1],
                })

    return {
        "status": "checked",
        "hostModules": symbol_index.get("stats"),
        "referencesChecked": checked,
        "missingSymbolCount": len(missing_symbols),
        "missingReferenceCount": high_conf_missing_refs,
        "examples": missing_examples,
        "note": "Advisory check of high-confidence `renpy.module.attr` references on parsed host modules; dynamic getattr and unparsed/extension modules are not flagged.",
    }
