"""Isolated execution context and write-boundary enforcement for plugins."""

from __future__ import annotations

import hashlib
import os
import uuid
from pathlib import Path, PurePosixPath
from typing import Any, Callable

from plugins.manifest_schema import safe_relpath


class PluginViolation(RuntimeError):
    """A plugin attempted an undeclared or unsafe filesystem write."""


class PluginExecutionError(RuntimeError):
    """A selected plugin raised an error during apply or shell execution."""

    def __init__(self, plugin_id: str, phase: str, cause: BaseException):
        super().__init__(f"Plugin {plugin_id} failed in {phase} phase: {cause}")
        self.plugin_id = plugin_id
        self.phase = phase
        self.__cause__ = cause


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_path(path: Path) -> str | None:
    try:
        return _sha256_bytes(path.read_bytes())
    except OSError:
        return None


def _atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        path.unlink()
    elif path.exists() and not path.is_file():
        raise PluginViolation(f"Target exists and is not a regular file: {path}")
    tmp = path.parent / f".{path.name}.vnm-{os.getpid()}-{uuid.uuid4().hex[:8]}.tmp"
    try:
        with open(tmp, "wb") as fh:
            fh.write(data)
        os.replace(tmp, path)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def _all_entries(root: Path) -> set[str]:
    found: set[str] = set()
    if not root.is_dir():
        return found
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        base = Path(dirpath)
        for name in list(dirnames):
            p = base / name
            if p.is_symlink():
                found.add(p.relative_to(root).as_posix())
                dirnames.remove(name)
        for name in filenames:
            found.add((base / name).relative_to(root).as_posix())
    return found


class PluginContext:
    """Per-plugin execution context exposing only owned writes and read-only SDK access."""

    def __init__(
        self,
        *,
        manifest: dict[str, Any],
        lane: str,
        host_version: str,
        host_release: str | None,
        host_sdk_path: str | Path,
        overlay_dir: str | Path,
        output_dir: str | Path | None = None,
        source_game_path: str | Path | None = None,
        game_facts: dict | None = None,
        source_profile: str = "unknown",
        params: dict | None = None,
        shared: dict | None = None,
        provenance: dict | None = None,
    ):
        self.manifest = manifest
        self.plugin_id = manifest["id"]
        self.lane = lane
        self.host_version = host_version
        self.host_release = host_release or host_version
        self.host_sdk_path = Path(host_sdk_path)
        self.overlay_dir = Path(overlay_dir)
        self.output_dir = Path(output_dir) if output_dir is not None else None
        self.source_game_path = Path(source_game_path) if source_game_path is not None else None
        self.game_facts = game_facts or {}
        self.source_profile = source_profile
        self.params = params or {}
        self.shared = shared if shared is not None else {}
        self.provenance = provenance if provenance is not None else {}

    @property
    def sdk_path(self) -> Path:
        """Alias used by wrappers around legacy overlay helpers (read-only use)."""
        return self.host_sdk_path

    @property
    def sdk_version(self) -> str:
        return self.host_version

    # ── Read-only helpers ─────────────────────────────────
    def read_host_sdk_bytes(self, relpath: str) -> bytes:
        if not safe_relpath(relpath):
            raise PluginViolation(f"Unsafe host SDK path: {relpath!r}")
        root = self.host_sdk_path.resolve()
        target = (root / PurePosixPath(relpath)).resolve()
        if not target.is_relative_to(root):
            raise PluginViolation(f"Host SDK path escapes SDK root: {relpath!r}")
        try:
            return target.read_bytes()
        except OSError:
            return b""

    def read_host_sdk_text(self, relpath: str) -> str | None:
        data = self.read_host_sdk_bytes(relpath)
        if not data:
            return None
        try:
            return data.decode("utf-8")
        except UnicodeDecodeError:
            return None

    def read_source_game_bytes(self, relpath: str) -> bytes | None:
        if self.source_game_path is None or not safe_relpath(relpath):
            return None
        target = self.source_game_path / PurePosixPath(relpath)
        try:
            return target.read_bytes()
        except OSError:
            return None

    # ── Declared writes ───────────────────────────────────
    def _check_owner(self, relpath: str, allowed: list[str], root: Path | None, kind: str) -> Path:
        if not safe_relpath(relpath) or relpath not in allowed:
            raise PluginViolation(f"{self.plugin_id} is not allowed to write {kind} path {relpath!r}")
        if root is None:
            raise PluginViolation(f"{kind} directory is not available in this phase")
        resolved_root = root.resolve()
        target = root / PurePosixPath(relpath)
        resolved_parent = target.parent.resolve()
        if not resolved_parent.is_relative_to(resolved_root):
            raise PluginViolation(f"{kind} write parent escapes root via symlink: {relpath!r}")
        return target

    def write_overlay_bytes(self, relpath: str, data: bytes) -> None:
        target = self._check_owner(relpath, self.manifest["ownsOverlayFiles"], self.overlay_dir, "overlay")
        _atomic_write(target, data)
        self.provenance[relpath] = _sha256_bytes(data)

    def write_overlay_file(self, relpath: str, content: str | bytes) -> None:
        data = content.encode("utf-8") if isinstance(content, str) else bytes(content)
        self.write_overlay_bytes(relpath, data)

    def write_shell_bytes(self, relpath: str, data: bytes) -> None:
        target = self._check_owner(relpath, self.manifest["ownsShellFiles"], self.output_dir, "shell")
        _atomic_write(target, data)
        self.provenance[f"shell:{relpath}"] = _sha256_bytes(data)

    def write_shell_file(self, relpath: str, content: str | bytes) -> None:
        data = content.encode("utf-8") if isinstance(content, str) else bytes(content)
        self.write_shell_bytes(relpath, data)

    def inject_shell_hook(self, position: str, snippet: str) -> None:
        """Insert an HTML/JS snippet into the base shell's named marker slot.

        Plugins using this slot API never declare `index.html` in `ownsShellFiles`;
        markers are retained so hooks compose in deterministic execution order.
        """
        from plugins.base_shell import inject_html_marker

        if self.output_dir is None:
            raise PluginViolation("Shell hook injection requires output_dir")
        target = self.output_dir / "index.html"
        try:
            document = target.read_text(encoding="utf-8")
        except OSError as exc:
            raise PluginViolation(f"Base shell index.html missing or unreadable: {exc}") from exc
        updated = inject_html_marker(document, position, snippet)
        _atomic_write(target, updated.encode("utf-8"))
        self.provenance[f"hook:{position}"] = _sha256_bytes(snippet.encode("utf-8"))
        self.provenance["shell:index.html"] = _sha256_bytes(updated.encode("utf-8"))

    # ── Verified thin wrappers around legacy tested helpers ──
    def apply_overlay_wrapper(self, fn: Callable, *args, **kwargs):
        """Run a legacy `fn(overlay_path, *args)` helper and enforce file boundaries."""
        before_files = _all_entries(self.overlay_dir)
        game_root = self.overlay_dir / "game"
        rpy_before: dict[str, str | None] = {}
        if game_root.is_dir():
            for p in game_root.rglob("*.rpy"):
                if p.is_file():
                    rpy_before[p.relative_to(self.overlay_dir).as_posix()] = _sha256_path(p)
        for rel in self.manifest["ownsOverlayFiles"]:
            p = self.overlay_dir / PurePosixPath(rel)
            if p.exists() or p.is_symlink():
                self.provenance.setdefault("preexisting", {})[rel] = _sha256_path(p)

        result = fn(str(self.overlay_dir), *args, **kwargs)

        after_files = _all_entries(self.overlay_dir)
        new_files = after_files - before_files
        removed_files = before_files - after_files
        owned = set(self.manifest["ownsOverlayFiles"])
        unexpected_new = sorted(new_files - owned)
        if unexpected_new or removed_files:
            raise PluginViolation(
                f"{self.plugin_id} modified undeclared overlay paths (new={unexpected_new}, removed={sorted(removed_files)})"
            )
        if not self.manifest.get("modifiesExistingScripts"):
            modified_existing = []
            for rel, old_hash in rpy_before.items():
                if _sha256_path(self.overlay_dir / PurePosixPath(rel)) != old_hash:
                    modified_existing.append(rel)
            if modified_existing:
                raise PluginViolation(f"{self.plugin_id} modified pre-existing scripts without permission: {modified_existing}")
        else:
            for rel in sorted(after_files & before_files):
                if rel.endswith(".rpy"):
                    new_hash = _sha256_path(self.overlay_dir / PurePosixPath(rel))
                    if rpy_before.get(rel) != new_hash:
                        self.provenance[f"modified:{rel}"] = new_hash

        for rel in sorted(owned):
            target = self.overlay_dir / PurePosixPath(rel)
            if target.is_file():
                digest = _sha256_path(target)
                self.provenance[rel] = digest
                if "preexisting" in self.provenance and rel in self.provenance["preexisting"] \
                        and self.provenance["preexisting"][rel] == digest and rel in rpy_before:
                    # Overwriting an identically pre-existing owned file is still declared.
                    pass
        return result

    def apply_shell_wrapper(self, fn: Callable, target_arg, *args, **kwargs):
        """Run a legacy shell helper and verify only declared shell files changed."""
        root = self.output_dir
        if root is None:
            raise PluginViolation("Shell wrapper called without output_dir")
        before_files = _all_entries(root)
        hashed_suffixes = {".html", ".js", ".json"}
        hashes_before = {
            rel: _sha256_path(root / PurePosixPath(rel))
            for rel in before_files
            if PurePosixPath(rel).suffix.lower() in hashed_suffixes
        }

        result = fn(target_arg, *args, **kwargs)

        after_files = _all_entries(root)
        new_files = after_files - before_files
        removed_files = before_files - after_files
        changed_files = {
            rel for rel in (before_files & after_files)
            if rel in hashes_before and _sha256_path(root / PurePosixPath(rel)) != hashes_before[rel]
        }
        owned = set(self.manifest["ownsShellFiles"])
        touched = new_files | removed_files | changed_files
        if not touched.issubset(owned):
            raise PluginViolation(f"{self.plugin_id} touched undeclared shell files: {sorted(touched - owned)}")
        for rel in sorted(owned):
            target = root / PurePosixPath(rel)
            if target.is_file():
                self.provenance[f"shell:{rel}"] = _sha256_path(target)
        return result
