"""Detect game engine versions and maintain a cache of matching Ren'Py SDKs."""

from __future__ import annotations

import os
from pathlib import Path, PurePosixPath
import re
import shutil
import tarfile
import tempfile
import threading
import zipfile

import httpx

from logger import setup_logger

logger = setup_logger("vnm-builder.sdk")

_LIVE2D_WEB = "lib/web/live2dcubismcore.js"
_LIVE2D_SUPPORT_PATHS = (
    "lib/py3-linux-x86_64/libLive2DCubismCore.so",
    "lib/py3-windows-x86_64/Live2DCubismCore.dll",
    "lib/py3-mac-universal/libLive2DCubismCore.dylib",
    _LIVE2D_WEB,
)


def _copy_live2d_support(source: Path, destination: Path) -> list[str]:
    """Fill missing optional Live2D runtime files without replacing a release's copy."""
    copied = []
    for relative in _LIVE2D_SUPPORT_PATHS:
        source_file = source / relative
        destination_file = destination / relative
        if source_file == destination_file or not source_file.is_file() or destination_file.exists():
            continue
        destination_file.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source_file, destination_file)
        copied.append(relative)
    return copied


def game_uses_live2d(game_path: str | Path) -> bool:
    """Detect extracted Cubism models without importing game or engine code."""
    game_directory = Path(game_path) / "game"
    for directory, _, files in os.walk(game_directory):
        if any(name.lower().endswith(".model3.json") for name in files):
            return True
    return False


class Live2DSupportError(RuntimeError):
    pass


class SDKNotCachedError(RuntimeError):
    pass


class SDKInUseError(RuntimeError):
    pass


class SDKPreparationCancelled(RuntimeError):
    pass


def detect_renpy_version(base_path: str | Path) -> str | None:
    """Read a bundled engine's version without importing or executing its code."""
    base = Path(base_path)
    candidates = [base / "renpy" / "__init__.py", base / "renpy" / "vc_version.py"]
    for path in candidates:
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue

        match = re.search(
            r"(?m)^\s*version\s*=\s*[\"']([0-9]+\.[0-9]+(?:\.[0-9]+){1,2})[\"']",
            text,
        )
        if match:
            return match.group(1)

        match = re.search(
            r"(?m)^\s*version_tuple\s*=\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*(\d+))?",
            text,
        )
        if match:
            return ".".join(part for part in match.groups() if part is not None)

        match = re.search(r"(?m)^\s*vc_version\s*=\s*(\d+)", text)
        if match:
            value = int(match.group(1))
            major = value // 1_000_000
            minor = (value % 1_000_000) // 10_000
            patch = value % 10_000
            return f"{major}.{minor}.{patch}"
    return None


def release_version(value: str | None) -> str | None:
    """Return the downloadable major.minor.patch release, excluding its build number."""
    if not value:
        return None
    match = re.match(r"^\s*(\d+)\.(\d+)\.(\d+)(?:\D|$)", value)
    return ".".join(match.groups()) if match else None


def _safe_archive_parts(name: str) -> tuple[str, ...]:
    path = PurePosixPath(name)
    if path.is_absolute() or not path.parts or ".." in path.parts:
        raise RuntimeError(f"Unsafe path in Ren'Py distribution: {name}")
    return path.parts


def _strip_single_root(names: list[str]) -> str:
    roots = set()
    for name in names:
        parts = _safe_archive_parts(name)
        roots.add(parts[0])
    if len(roots) != 1:
        raise RuntimeError("Unexpected Ren'Py distribution archive layout")
    return roots.pop()


def _extract_sdk(archive_path: Path, destination: Path) -> None:
    with tarfile.open(archive_path, "r:bz2") as archive:
        members = archive.getmembers()
        _strip_single_root([member.name for member in members])
        selected = []
        for member in members:
            parts = _safe_archive_parts(member.name)
            if len(parts) == 1:
                continue
            if member.issym() or member.islnk():
                link = PurePosixPath(member.linkname)
                if link.is_absolute() or ".." in link.parts:
                    raise RuntimeError(f"Unsafe link in Ren'Py SDK: {member.name}")
            member.name = str(PurePosixPath(*parts[1:]))
            selected.append(member)
        archive.extractall(destination, members=selected, filter="tar")


def _extract_web(archive_path: Path, destination: Path) -> None:
    with zipfile.ZipFile(archive_path) as archive:
        members = archive.infolist()
        _strip_single_root([member.filename for member in members])
        selected = []
        for member in members:
            parts = _safe_archive_parts(member.filename)
            if len(parts) == 1:
                continue
            member.filename = str(PurePosixPath(*parts[1:]))
            selected.append(member)
        archive.extractall(destination, members=selected)


def _directory_size(root: Path, exclude: Path | None = None) -> int:
    total = 0
    for directory, directories, files in os.walk(root):
        parent = Path(directory)
        if exclude is not None:
            directories[:] = [name for name in directories if parent / name != exclude]
        for name in files:
            try:
                total += (parent / name).lstat().st_size
            except OSError:
                pass
    return total


class RenPySDKManager:
    """Install each required release once beneath the existing SDK volume."""

    def __init__(self, default_path: str | Path, default_version: str):
        self.default_path = Path(default_path)
        self.default_version = default_version
        self.default_release = release_version(default_version)
        self.cache_root = self.default_path / ".vnm-sdk-versions"
        self._locks: dict[str, threading.Lock] = {}
        self._usage: dict[str, int] = {}
        self._locks_guard = threading.Lock()

    def _lock(self, release: str) -> threading.Lock:
        with self._locks_guard:
            return self._locks.setdefault(release, threading.Lock())

    def _change_usage(self, release: str, amount: int) -> None:
        with self._locks_guard:
            count = self._usage.get(release, 0) + amount
            if count < 0:
                raise RuntimeError("SDK usage accounting underflow")
            if count:
                self._usage[release] = count
            else:
                self._usage.pop(release, None)

    def in_use(self, release: str) -> bool:
        with self._locks_guard:
            return self._usage.get(release, 0) > 0

    def _release_for_path(self, path: str | Path) -> str:
        sdk = Path(path)
        if sdk == self.default_path:
            return self.default_release or "default"
        try:
            relative = sdk.relative_to(self.cache_root)
        except ValueError as exc:
            raise ValueError("SDK path is outside the managed cache") from exc
        if len(relative.parts) != 1 or release_version(relative.name) != relative.name:
            raise ValueError("Invalid managed SDK path")
        return relative.name

    def acquire(self, path: str | Path) -> None:
        release = self._release_for_path(path)
        with self._lock(release):
            if release != (self.default_release or "default") and not self._usable(self.cache_root / release):
                raise SDKNotCachedError(f"Ren'Py SDK {release} is no longer cached")
            self._change_usage(release, 1)

    def release(self, path: str | Path) -> None:
        self._change_usage(self._release_for_path(path), -1)

    @staticmethod
    def _usable(path: Path) -> bool:
        launcher = (path / "renpy.sh").is_file() or (path / "renpy.py").is_file()
        web = path / "web"
        return launcher and web.is_dir() and any(web.iterdir())

    def cached(self, release: str) -> Path | None:
        if release_version(release) != release:
            return None
        target = self.cache_root / release
        return target if self._usable(target) else None

    def describe(self, path: Path, release: str | None, is_default: bool = False) -> dict:
        return {
            "release": release,
            "version": detect_renpy_version(path),
            "path": str(path),
            "sizeBytes": _directory_size(path, self.cache_root if is_default else None),
            "isDefault": is_default,
            "removable": not is_default,
            "inUse": bool(release and self.in_use(release)),
        }

    def list_cached(self) -> list[dict]:
        entries = []
        if self.default_path.exists():
            entries.append(self.describe(self.default_path, self.default_release, True))
        if self.cache_root.is_dir():
            for path in sorted(self.cache_root.iterdir(), key=lambda item: item.name):
                if path.is_dir() and release_version(path.name) == path.name and self._usable(path):
                    entries.append(self.describe(path, path.name))
        return entries

    def remove(self, release: str) -> bool:
        if release_version(release) != release:
            raise ValueError("Invalid Ren'Py release")
        if release == self.default_release:
            raise SDKInUseError("The configured fallback SDK cannot be removed")
        target = self.cache_root / release
        if self.in_use(release):
            raise SDKInUseError(f"Ren'Py SDK {release} is in use or downloading")
        with self._lock(release):
            if self.in_use(release):
                raise SDKInUseError(f"Ren'Py SDK {release} is in use or downloading")
            if not target.exists():
                return False
            shutil.rmtree(target)
            logger.info("Removed cached Ren'Py SDK %s", release)
            return True

    def prepare_live2d_support(
        self,
        sdk_path: str | Path,
        game_path: str | Path,
        build_source: str | Path,
    ) -> list[str]:
        """Supply a detected Live2D game with configured or bundled runtime support."""
        if not game_uses_live2d(build_source):
            return []

        sdk = Path(sdk_path)
        release = self._release_for_path(sdk)
        with self._lock(release):
            copied = _copy_live2d_support(self.default_path, sdk)
            copied.extend(_copy_live2d_support(Path(game_path), sdk))

        if not (sdk / _LIVE2D_WEB).is_file():
            configured_web = self.default_path / _LIVE2D_WEB
            raise Live2DSupportError(
                f"Live2D content detected, but Ren'Py SDK {release} has no browser Cubism runtime. "
                f"Install Cubism SDK for Web as {configured_web}, then retry the build. "
                "The game cannot run in a browser without it."
            )
        return copied

    def ensure(self, release: str, cancel_event: threading.Event | None = None) -> Path:
        """Return a complete cached SDK, downloading it atomically if necessary."""
        if release_version(release) != release:
            raise ValueError("Invalid Ren'Py release")
        target = self.cache_root / release
        self._change_usage(release, 1)
        try:
            with self._lock(release):
                if self._usable(target):
                    return target
                self.cache_root.mkdir(parents=True, exist_ok=True)
                work = Path(tempfile.mkdtemp(prefix=f".{release}-", dir=self.cache_root))
                try:
                    payload = work / "payload"
                    payload.mkdir()
                    sdk_archive = work / "sdk.tar.bz2"
                    web_archive = work / "web.zip"
                    self._download(
                        f"https://www.renpy.org/dl/{release}/renpy-{release}-sdk.tar.bz2",
                        sdk_archive,
                        cancel_event,
                    )
                    _extract_sdk(sdk_archive, payload)
                    self._download(
                        f"https://www.renpy.org/dl/{release}/renpy-{release}-web.zip",
                        web_archive,
                        cancel_event,
                    )
                    _extract_web(web_archive, payload / "web")

                    for name in ("index.html", "web-presplash.webp"):
                        custom = self.default_path / "web" / name
                        if custom.is_file():
                            shutil.copy2(custom, payload / "web" / name)

                    _copy_live2d_support(self.default_path, payload)

                    if cancel_event and cancel_event.is_set():
                        raise SDKPreparationCancelled("SDK preparation was cancelled")
                    launcher = payload / "renpy.sh"
                    if launcher.is_file():
                        launcher.chmod(launcher.stat().st_mode | 0o111)
                    if not self._usable(payload):
                        raise RuntimeError("Downloaded SDK or web platform is incomplete")
                    if target.exists():
                        if self._usable(target):
                            return target
                        raise RuntimeError(f"Incomplete SDK cache already exists: {target}")
                    payload.rename(target)
                    logger.info("Installed Ren'Py SDK %s at %s", release, target)
                    return target
                finally:
                    shutil.rmtree(work, ignore_errors=True)
        except SDKPreparationCancelled:
            raise
        except Exception as exc:
            raise RuntimeError(
                f"Unable to provision Ren'Py SDK {release} at {target}: {exc}"
            ) from exc
        finally:
            self._change_usage(release, -1)

    @staticmethod
    def _download(
        url: str,
        destination: Path,
        cancel_event: threading.Event | None = None,
    ) -> None:
        timeout = httpx.Timeout(connect=30.0, read=300.0, write=30.0, pool=30.0)
        if cancel_event and cancel_event.is_set():
            raise SDKPreparationCancelled("SDK preparation was cancelled")
        with httpx.stream(
            "GET",
            url,
            follow_redirects=True,
            timeout=timeout,
            headers={"User-Agent": "VNoctis-Builder/1.0"},
        ) as response:
            response.raise_for_status()
            with destination.open("wb") as stream:
                for chunk in response.iter_bytes(1024 * 1024):
                    if cancel_event and cancel_event.is_set():
                        raise SDKPreparationCancelled("SDK preparation was cancelled")
                    stream.write(chunk)
