"""Non-executing static monkeypatch and OS-coupling screening for Ren'Py scripts.

Derives risk from engine coupling targets (module/class attribute writes and
specific calls), never from mere mentions of ``renpy`` in dialogue. Uses ``ast``
when syntax parses and a token-stream fallback for Python 2-only syntax so
assignments, ``setattr`` calls, and import-hook mutations are still caught without
matching comments or string literals.
"""

from __future__ import annotations

import ast
import io
import re
import tokenize

from script_blocks import extract_inline_python_expressions, extract_python_block_spans

MAX_FINDINGS = 200

BENIGN_TARGET_PREFIXES = ("config", "gui", "store", "style", "renpy.config")

HIGH_RISK_MODULE_PREFIXES = (
    "renpy.core",
    "renpy.game",
    "renpy.script",
    "renpy.parser",
    "renpy.lexer",
    "renpy.python",
    "renpy.loadsave",
    "renpy.savelocation",
    "renpy.audio.audio",
    "renpy.audio.renpysound",
    "renpy.display.core",
    "renpy.display.render",
    "renpy.display.video",
    "renpy.display.interface",
    "renpy.ast",
    "renpy.emscripten",
    "emscripten",
)

BOOTSTRAP_PREFIXES = ("renpy.__main__", "renpy.bootstrap", "renpy.main")
IMPORT_HOOK_TARGETS = ("sys.meta_path", "sys.path_hooks")

CTYPES_LOAD_NAMES = {
    "ctypes.CDLL",
    "ctypes.WinDLL",
    "ctypes.OleDLL",
    "ctypes.PyDLL",
    "ctypes.cdll.LoadLibrary",
    "ctypes.windll.LoadLibrary",
    "ctypes.CDLL.LoadLibrary",
    "cdll.LoadLibrary",
}

SUBPROCESS_CALL_NAMES = {
    "subprocess.Popen",
    "subprocess.call",
    "subprocess.run",
    "subprocess.check_call",
    "subprocess.check_output",
    "os.system",
    "os.popen",
    "os.startfile",
}

DISPLAYABLE_INTERNAL_METHODS = {"interact_core", "_render", "_interact", "__getattr__"}
INTERNAL_METHOD_MUTATORS = {"append", "insert", "extend", "pop", "remove", "clear"}


def _starts_module_path(target: str, prefixes) -> str | None:
    for p in prefixes:
        if target == p or target.startswith(p + "."):
            return p
    return None


def classify_assignment_target(target: str) -> tuple[str, str, str, str] | None:
    """Return (ruleId, category, level, symbol) for an attribute-name write, else None."""
    if not target or target in BENIGN_TARGET_PREFIXES:
        return None
    if any(target.startswith(p + ".") for p in BENIGN_TARGET_PREFIXES):
        return None
    if target in ("__import__", "builtins.__import__", "__builtin__.__import__"):
        return ("import-hook-builtin", "import-hook", "high-risk", target)
    if target in IMPORT_HOOK_TARGETS or _starts_module_path(target, IMPORT_HOOK_TARGETS):
        return ("import-hook-path", "import-hook", "high-risk", target)
    if target.startswith("renpy.") and target.endswith(".__getattr__"):
        return ("engine-getattr-override", "engine-core", "high-risk", target)
    boot = _starts_module_path(target, BOOTSTRAP_PREFIXES)
    if boot and target != boot:
        return ("engine-bootstrap-mutation", "engine-core", "high-risk", target)
    mod = _starts_module_path(target, HIGH_RISK_MODULE_PREFIXES)
    if mod and target != mod:
        rule = "emscripten-bridge-mutation" if target.startswith(("emscripten", "renpy.emscripten")) else "engine-module-mutation"
        return (rule, "engine-core", "high-risk", target)
    return None


def classify_call_name(name: str, has_cffi: bool = False) -> tuple[str, str, str, str] | None:
    """Classify a resolved call target name (no arguments needed)."""
    if not name:
        return None
    if name in CTYPES_LOAD_NAMES or (name.startswith("ctypes.") and name.endswith("LoadLibrary")):
        return ("native-ctypes-load", "native-library", "native-only", name)
    if has_cffi and (name == "dlopen" or name.endswith(".dlopen")):
        return ("native-cffi-load", "native-library", "native-only", name)
    if name in SUBPROCESS_CALL_NAMES or name.startswith("os.spawn") or name.startswith("os.exec"):
        return ("os-process-exec", "os-process", "native-only", name)
    if name == "socket.socket":
        return ("raw-socket", "os-network", "review", name)
    return None


def _is_setattr_name(func_name: str | None) -> bool:
    return func_name in ("setattr",) or (bool(func_name) and str(func_name).endswith(".setattr") and func_name.startswith(("builtins", "__builtin__")))


class _UnitAnalyzer(ast.NodeVisitor):
    def __init__(self, emit, file_name: str, line_offset: int):
        self.emit_fn = emit
        self.file_name = file_name
        self.line_offset = line_offset
        self.aliases: dict[str, str] = {
            "renpy": "renpy", "sys": "sys", "os": "os", "ctypes": "ctypes",
            "subprocess": "subprocess", "socket": "socket", "builtins": "builtins",
            "__builtin__": "__builtin__", "setattr": "setattr",
        }
        self.has_cffi = False
        self._class_stack: list[str] = []

    def _lineno(self, node) -> int:
        return self.line_offset + max(0, getattr(node, "lineno", 1) - 1)

    def _dotted(self, node) -> str | None:
        if isinstance(node, ast.Name):
            return self.aliases.get(node.id, node.id)
        if isinstance(node, ast.Attribute):
            base = self._dotted(node.value)
            return f"{base}.{node.attr}" if base else node.attr
        if isinstance(node, ast.Subscript):
            val = self._dotted(node.value)
            if val == "sys.modules":
                key = node.slice
                if isinstance(key, ast.Constant) and isinstance(key.value, str):
                    return key.value
        return None

    def _alias_import(self, module: str, asname: str | None) -> str:
        return asname or module

    def visit_Import(self, node):
        for alias in node.names:
            local = alias.asname or alias.name.split(".")[0]
            bound = alias.name if alias.asname else alias.name.split(".")[0]
            self.aliases[local] = bound
            if bound == "cffi" or alias.name == "cffi":
                self.has_cffi = True

    def visit_ImportFrom(self, node):
        if not node.module or node.level:
            return
        for alias in node.names:
            local = alias.asname or alias.name
            full = f"{node.module}.{alias.name}"
            self.aliases[local] = full
            if node.module == "cffi":
                self.has_cffi = True

    def visit_ClassDef(self, node):
        base_names = [self._dotted(b) or "" for b in node.bases]
        is_public_subclass = any(
            b == "Character" or b.endswith(".Character") or b == "Displayable" or b.endswith(".Displayable")
            for b in base_names
        )
        if is_public_subclass:
            for stmt in node.body:
                if isinstance(stmt, ast.FunctionDef) and stmt.name in DISPLAYABLE_INTERNAL_METHODS:
                    self.emit_fn(
                        "displayable-internal-override", "displayable-subclass", "review",
                        f"{node.name}.{stmt.name}", self._lineno(stmt), self.file_name,
                    )
        self._class_stack.append(node.name)
        self.generic_visit(node)
        self._class_stack.pop()

    def _check_targets(self, targets):
        for t in targets:
            target = self._dotted(t)
            if not target:
                continue
            found = classify_assignment_target(target)
            if found:
                self.emit_fn(*found, self._lineno(t), self.file_name)
            elif self._class_stack:
                # Game-defined class attribute assignments (e.g. MyClass.foo = ...) are not engine monkeypatches.
                pass

    def visit_Assign(self, node):
        self._check_targets(node.targets)
        self.generic_visit(node)

    def visit_AnnAssign(self, node):
        self._check_targets([node.target])
        self.generic_visit(node)

    def visit_AugAssign(self, node):
        self._check_targets([node.target])
        self.generic_visit(node)

    def visit_Call(self, node):
        func = node.func
        name = self._dotted(func)
        line = self._lineno(node)

        if name == "renpy.register_statement":
            label = "renpy.register_statement"
            if node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
                label = node.args[0].value
            self.emit_fn("custom-statement", "custom-statement", "review", label, line, self.file_name)

        if _is_setattr_name(name) and node.args:
            base = self._dotted(node.args[0])
            if base:
                attr = None
                if len(node.args) >= 2 and isinstance(node.args[1], ast.Constant) and isinstance(node.args[1].value, str):
                    attr = node.args[1].value
                full_target = f"{base}.{attr}" if attr else base
                found = classify_assignment_target(full_target) if attr else None
                if not found:
                    found = classify_assignment_target(base)
                if found:
                    rule, cat, lvl, _sym = found
                    sym = f"setattr({base}, {attr!r})" if attr else f"setattr({base}, ...)"
                    self.emit_fn(rule, cat, lvl, sym, line, self.file_name)

        # In-place list mutation on sys.meta_path / sys.path_hooks: sys.meta_path.append(...)
        if isinstance(func, ast.Attribute) and func.attr in INTERNAL_METHOD_MUTATORS:
            owner = self._dotted(func.value)
            if owner in IMPORT_HOOK_TARGETS:
                self.emit_fn("import-hook-path", "import-hook", "high-risk", f"{owner}.{func.attr}", line, self.file_name)

        call_found = classify_call_name(name or "", self.has_cffi)
        if call_found:
            self.emit_fn(*call_found, line, self.file_name)

        self.generic_visit(node)


def _token_strings_for_tokens(tokens):
    skipped = {tokenize.NEWLINE, tokenize.NL, tokenize.INDENT, tokenize.DEDENT, tokenize.COMMENT, tokenize.ENCODING, tokenize.ENDMARKER}
    out = [t for t in tokens if t.type not in skipped]
    return out, len(out)


def _tokens_to_chain(tokens, idx: int):
    """Read NAME(.NAME)* starting at idx. Returns (chain_str, end_index_exclusive)."""
    if idx >= len(tokens) or tokens[idx].type != tokenize.NAME:
        return None, idx
    parts = [tokens[idx].string]
    i = idx + 1
    while i + 1 < len(tokens) and tokens[i].string == "." and tokens[i + 1].type == tokenize.NAME:
        parts.append(tokens[i + 1].string)
        i += 2
    return ".".join(parts), i


def _scan_token_fallback(code: str, start_line: int, file_name: str, emit) -> None:
    raw_tokens = _partial_tokens(code)
    tokens, n = _token_strings_for_tokens(raw_tokens)

    # Build simple import alias table from tokens (import x.y as z / from x import y as z).
    aliases = {
        "renpy": "renpy", "sys": "sys", "os": "os", "ctypes": "ctypes",
        "subprocess": "subprocess", "socket": "socket", "builtins": "builtins",
        "__builtin__": "__builtin__", "setattr": "setattr",
    }
    has_cffi = False
    i = 0
    while i < n:
        tok = tokens[i]
        line = start_line + tok.start[0] - 1
        if tok.string == "import" and tok.type == tokenize.NAME:
            j = i + 1
            while j < n:
                first, end_i = _tokens_to_chain(tokens, j)
                if not first:
                    break
                mod_name = first
                local = first.split(".")[0]
                if end_i < n and tokens[end_i].string == "as" and end_i + 1 < n and tokens[end_i + 1].type == tokenize.NAME:
                    local = tokens[end_i + 1].string
                    end_i += 2
                    aliases[local] = mod_name
                else:
                    local = first.split(".")[0]
                    aliases[local] = local
                if first == "cffi" or mod_name == "cffi":
                    has_cffi = True
                j = end_i
                if j < n and tokens[j].string == ",":
                    j += 1
                    continue
                break
        elif tok.string == "from" and tok.type == tokenize.NAME:
            src, j = _tokens_to_chain(tokens, i + 1)
            if src and j < n and tokens[j].string == "import":
                j += 1
                if src == "cffi":
                    has_cffi = True
                while j < n:
                    nm_tok = tokens[j]
                    if nm_tok.type != tokenize.NAME:
                        break
                    full = f"{src}.{nm_tok.string}"
                    local = nm_tok.string
                    j += 1
                    if j + 1 < n and tokens[j].string == "as" and tokens[j + 1].type == tokenize.NAME:
                        local = tokens[j + 1].string
                        j += 2
                    aliases[local] = full
                    if j < n and tokens[j].string == ",":
                        j += 1
                        continue
                    break
        i += 1

    def _tok_dotted(chain_str: str) -> str:
        head, _, rest = chain_str.partition(".")
        resolved = aliases.get(head, head)
        return f"{resolved}.{rest}" if rest else resolved

    i = 0
    while i < n:
        tok = tokens[i]
        line = start_line + tok.start[0] - 1
        chain, end_i = _tokens_to_chain(tokens, i)
        if not chain:
            i += 1
            continue
        resolved = _tok_dotted(chain)
        nxt = tokens[end_i].string if end_i < n else ""

        if resolved == "renpy.register_statement" and nxt == "(":
            label = resolved
            # First arg literal string token
            if end_i + 1 < n and tokens[end_i + 1].type == tokenize.STRING:
                try:
                    val = ast.literal_eval(tokens[end_i + 1].string)
                    if isinstance(val, str):
                        label = val
                except Exception:
                    pass
            emit("custom-statement", "custom-statement", "review", label, line, file_name)

        if _is_setattr_name(resolved) and nxt == "(":
            arg1, j1 = _tokens_to_chain(tokens, end_i + 1)
            if arg1:
                base = _tok_dotted(arg1)
                attr = None
                if j1 < n and tokens[j1].string == "," and j1 + 1 < n and tokens[j1 + 1].type == tokenize.STRING:
                    try:
                        v = ast.literal_eval(tokens[j1 + 1].string)
                        if isinstance(v, str):
                            attr = v
                    except Exception:
                        pass
                full_target = f"{base}.{attr}" if attr else base
                found = classify_assignment_target(full_target) if attr else None
                if not found:
                    found = classify_assignment_target(base)
                if found:
                    rule, cat, lvl, _s = found
                    sym = f"setattr({base}, {attr!r})" if attr else f"setattr({base}, ...)"
                    emit(rule, cat, lvl, sym, line, file_name)
            i = end_i
            continue

        # Method call on import hook list: sys.meta_path.append(...) — chain consumes `.append` too.
        for hook in IMPORT_HOOK_TARGETS:
            if resolved.startswith(hook + ".") and nxt == "(":
                method_name = resolved[len(hook) + 1:]
                if method_name in INTERNAL_METHOD_MUTATORS:
                    emit("import-hook-path", "import-hook", "high-risk", resolved, line, file_name)

        # Assignment targets: NAME(.NAME)* followed by '=' or augassign op (not '==').
        if nxt in ("=", "+=", "-=", "*=", "/=", "//=", "%=", "|=", "&=", "^=", ">>=", "<<=", "**="):
            found = classify_assignment_target(resolved)
            if found:
                emit(*found, line, file_name)

        # Calls
        if nxt == "(":
            call_found = classify_call_name(resolved, has_cffi)
            if call_found:
                emit(*call_found, line, file_name)

        i = end_i


def _partial_tokens(code: str) -> list:
    """Collect tokens incrementally so unterminated tails still yield earlier tokens."""
    out = []
    gen = tokenize.generate_tokens(io.StringIO(code).readline)
    try:
        while True:
            out.append(next(gen))
    except (StopIteration, tokenize.TokenError, IndentationError, SyntaxError):
        pass
    return out


def screen_monkeypatches(
    scripts: dict[str, str],
    py_files: dict[str, str] | None = None,
    native_plugin_count: int = 0,
) -> dict:
    """Screen Ren'Py `.rpy` texts and game `.py` sources without executing them.

    Returns JSON-safe ``monkeypatchScreen`` dict with overall `level`, `highRisk`
    and `nativeOnly` flags, bounded findings, custom statement names, and counts.
    """
    findings: list[dict] = []
    seen_keys: set[tuple] = set()
    statement_names: list[str] = []
    total_counts = {"native-only": 0, "high-risk": 0, "review": 0}
    truncated = False

    def make_emit(file_name: str):
        def emit(rule_id, category, level, symbol, line, _file=None):
            nonlocal truncated
            fname = _file or file_name
            key = (rule_id, fname, int(line), str(symbol))
            if key in seen_keys:
                return
            seen_keys.add(key)
            total_counts[level] = total_counts.get(level, 0) + 1
            if category == "custom-statement" and str(symbol) not in statement_names and len(statement_names) < 64:
                statement_names.append(str(symbol))
            if len(findings) >= MAX_FINDINGS:
                truncated = True
                return
            findings.append({
                "ruleId": rule_id,
                "file": fname,
                "line": int(line),
                "symbol": str(symbol)[:200],
                "category": category,
                "level": level,
            })
        return emit

    for file_name, text in sorted((scripts or {}).items()):
        if not isinstance(text, str):
            continue
        emit = make_emit(file_name)
        units: list[tuple[int, str]] = list(extract_python_block_spans(text)) + list(extract_inline_python_expressions(text))
        for start_line, code in units:
            _analyze_python_unit(code, start_line, file_name, emit)

    for file_name, text in sorted((py_files or {}).items()):
        if not isinstance(text, str):
            continue
        emit = make_emit(file_name)
        _analyze_python_unit(text, 1, file_name, emit)

    native_only_count = total_counts.get("native-only", 0)
    high_risk_count = total_counts.get("high-risk", 0)
    review_count = total_counts.get("review", 0)
    native_only = native_only_count > 0 or int(native_plugin_count or 0) > 0
    high_risk = high_risk_count > 0

    if native_only:
        level = "native-only"
    elif high_risk:
        level = "high-risk"
    elif review_count > 0:
        level = "review"
    else:
        level = "none"

    return {
        "level": level,
        "highRisk": high_risk,
        "nativeOnly": native_only,
        "nativePluginCount": int(native_plugin_count or 0),
        "totalFindings": sum(total_counts.values()),
        "truncated": truncated,
        "summary": {
            "nativeOnly": native_only_count,
            "highRisk": high_risk_count,
            "review": review_count,
            "customStatements": len(statement_names),
        },
        "statementNames": statement_names,
        "findings": findings,
        "disclaimer": "Static screening flags known engine/OS coupling patterns only; it cannot prove a build safe. Playwright verification remains the behavioral gate.",
    }


def _analyze_python_unit(code: str, start_line: int, file_name: str, emit) -> None:
    try:
        tree = ast.parse(code)
    except (SyntaxError, ValueError, MemoryError, RecursionError):
        _scan_token_fallback(code, start_line, file_name, emit)
        return
    analyzer = _UnitAnalyzer(emit, file_name, start_line)
    try:
        analyzer.visit(tree)
    except Exception:
        # Never let an unusual AST shape sink preflight; token pass still covers core rules.
        _scan_token_fallback(code, start_line, file_name, emit)
