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
_LIVE2D_NATIVE_LINUX = "lib/py3-linux-x86_64/libLive2DCubismCore.so"
_LIVE2D_SUPPORT_PATHS = (
    _LIVE2D_NATIVE_LINUX,
    "lib/py3-windows-x86_64/Live2DCubismCore.dll",
    "lib/py3-mac-universal/libLive2DCubismCore.dylib",
    _LIVE2D_WEB,
)
_LIVE2D_ARCHIVE_RULES = {
    "web": ((r"(?:^|/)Core/live2dcubismcore\.js$", _LIVE2D_WEB),),
    "native": (
        (r"(?:^|/)Core/dll/linux/x86_64/libLive2DCubismCore\.so$", _LIVE2D_NATIVE_LINUX),
        (r"(?:^|/)Core/dll/windows/x86_64/Live2DCubismCore\.dll$", "lib/py3-windows-x86_64/Live2DCubismCore.dll"),
        (r"(?:^|/)Core/dll/macos/libLive2DCubismCore\.dylib$", "lib/py3-mac-universal/libLive2DCubismCore.dylib"),
    ),
}
_MAX_LIVE2D_EXTRACTED_BYTES = 512 * 1024 * 1024


def _extract_live2d_archive(kind: str, archive_path: str | Path) -> dict[str, bytes]:
    rules = _LIVE2D_ARCHIVE_RULES.get(kind)
    if rules is None:
        raise ValueError("Invalid Live2D SDK archive type")
    extracted: dict[str, bytes] = {}
    total_size = 0
    try:
        with zipfile.ZipFile(archive_path) as archive:
            for info in archive.infolist():
                if info.is_dir():
                    continue
                target = next((target for pattern, target in rules if re.search(pattern, info.filename)), None)
                if target is None:
                    continue
                total_size += info.file_size
                if total_size > _MAX_LIVE2D_EXTRACTED_BYTES:
                    raise ValueError("Live2D SDK archive contains too much runtime data")
                extracted[target] = archive.read(info)
    except zipfile.BadZipFile as exc:
        raise ValueError("The uploaded Live2D SDK file is not a valid zip archive") from exc

    required = _LIVE2D_WEB if kind == "web" else _LIVE2D_NATIVE_LINUX
    if required not in extracted:
        expected = "Core/live2dcubismcore.js" if kind == "web" else "Core/dll/linux/x86_64/libLive2DCubismCore.so"
        raise ValueError(f"The Live2D {kind} SDK zip does not contain {expected}")
    return extracted


def _write_live2d_payload(
    payload: dict[str, bytes], destination: Path, overwrite: bool = False
) -> list[str]:
    written = []
    for relative, data in payload.items():
        target = destination / relative
        if target.exists() and not overwrite:
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_name(f".{target.name}.{os.getpid()}.tmp")
        try:
            temporary.write_bytes(data)
            os.replace(temporary, target)
            written.append(relative)
        finally:
            temporary.unlink(missing_ok=True)
    return written


def _copy_live2d_support(
    source: Path, destination: Path, overwrite: bool = False
) -> list[str]:
    """Copy optional Live2D runtime files without replacing a release's copy by default."""
    copied = []
    for relative in _LIVE2D_SUPPORT_PATHS:
        source_file = source / relative
        destination_file = destination / relative
        if source_file == destination_file or not source_file.is_file():
            continue
        if destination_file.exists() and not overwrite:
            continue
        destination_file.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source_file, destination_file)
        copied.append(relative)
    return copied


def game_uses_live2d(game_path: str | Path) -> bool:
    """Detect extracted Cubism models without importing game or engine code."""
    game_directory = Path(game_path) / "game"
    for _, _, files in os.walk(game_directory):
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
            r"(?m)^\s*version\s*=\s*(?:[rR][uU]?|[uU][rR]?)?[\"']([0-9]+\.[0-9]+(?:\.[0-9]+){1,2})[\"']",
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
        self.support_archive_dir = self.default_path / ".vnm-support"
        self._support_lock = threading.Lock()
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
        index = web / "index.html"
        if not (launcher and index.is_file()):
            return False
        if (web / "renpy.js").is_file():
            return True
        try:
            shell = index.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return False
        # Legacy RenPyWeb uses index.js; a modern renpy.js shell cannot run it.
        return "renpy.js" not in shell and "renpy.wasm" not in shell

    @staticmethod
    def _pyapp_web_complete(path: Path) -> bool:
        web = path / "web"
        return all((web / name).is_file() for name in ("index.js", "index.wasm", "hash.txt"))

    def _web_complete(self, path: Path, release: str) -> bool:
        if not self._usable(path):
            return False
        if int(release.split(".")[0]) < 8:
            return self._pyapp_web_complete(path)
        return True

    def cached(self, release: str) -> Path | None:
        if release_version(release) != release:
            return None
        target = self.cache_root / release
        return target if self._web_complete(target, release) else None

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

    def _support_archive_candidates(self, kind: str) -> list[Path]:
        prefix = "CubismSdkForWeb-" if kind == "web" else "CubismSdkForNative-"
        legacy = sorted(self.default_path.glob(f"{prefix}*.zip")) if self.default_path.is_dir() else []
        uploaded = self.support_archive_dir / ("web.zip" if kind == "web" else "native.zip")
        uploaded_files = [uploaded] if uploaded.is_file() else []
        return uploaded_files + [path for path in legacy if path.is_file()]

    def _all_sdk_targets(self) -> list[Path]:
        targets = [self.default_path]
        if self.cache_root.is_dir():
            targets.extend(
                path for path in sorted(self.cache_root.iterdir(), key=lambda item: item.name)
                if path.is_dir() and release_version(path.name) == path.name and self._usable(path)
            )
        return targets

    def live2d_support_status(self) -> dict:
        return {
            "web": (self.default_path / _LIVE2D_WEB).is_file(),
            "native": (self.default_path / _LIVE2D_NATIVE_LINUX).is_file(),
            "archives": {
                "web": bool(self._support_archive_candidates("web")),
                "native": bool(self._support_archive_candidates("native")),
            },
        }

    def install_persistent_live2d_support(self) -> None:
        """Reapply persisted Cubism zips and existing support files to every cached SDK."""
        with self._support_lock:
            for kind in ("native", "web"):
                for archive_path in self._support_archive_candidates(kind):
                    try:
                        payload = _extract_live2d_archive(kind, archive_path)
                    except (ValueError, OSError, RuntimeError) as exc:
                        logger.warning("Could not apply Live2D archive %s: %s", archive_path, exc)
                        continue
                    _write_live2d_payload(payload, self.default_path, overwrite=False)
            for sdk in self._all_sdk_targets():
                _copy_live2d_support(self.default_path, sdk, overwrite=False)

    def install_live2d_archive(self, kind: str, archive_path: str | Path) -> dict:
        """Validate a Cubism zip, persist it, and apply it to default and cached SDKs."""
        source = Path(archive_path)
        payload = _extract_live2d_archive(kind, source)
        persisted = self.support_archive_dir / ("web.zip" if kind == "web" else "native.zip")
        with self._support_lock:
            self.support_archive_dir.mkdir(parents=True, exist_ok=True)
            temporary_archive = persisted.with_suffix(f".{os.getpid()}.tmp")
            try:
                shutil.copy2(source, temporary_archive)
                os.replace(temporary_archive, persisted)
            finally:
                temporary_archive.unlink(missing_ok=True)

            written = _write_live2d_payload(payload, self.default_path, overwrite=True)
            for sdk in self._all_sdk_targets():
                _write_live2d_payload(payload, sdk, overwrite=True)

        logger.info("Installed persistent Live2D %s support (%d files)", kind, len(written))
        return {"kind": kind, "installed": written, "support": self.live2d_support_status()}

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
        self.install_persistent_live2d_support()
        with self._lock(release):
            copied = _copy_live2d_support(self.default_path, sdk)
            copied.extend(_copy_live2d_support(Path(game_path), sdk))

        if not (sdk / _LIVE2D_WEB).is_file():
            configured_web = self.default_path / _LIVE2D_WEB
            raise Live2DSupportError(
                f"Live2D content detected, but Ren'Py SDK {release} has no browser Cubism runtime. "
                f"Upload Cubism SDK for Web in Admin → Ren’Py SDK cache, or install it as {configured_web}. "
                "The game cannot run in a browser without it. Retry the build after installing it."
            )
        return copied

    def ensure(self, release: str, cancel_event: threading.Event | None = None) -> Path:
        """Return a complete cached SDK, downloading it atomically if necessary."""
        if release_version(release) != release:
            raise ValueError("Invalid Ren'Py release")
        target = self.cache_root / release
        self._change_usage(release, 1)
        try:
            self.install_persistent_live2d_support()
            with self._lock(release):
                if self._web_complete(target, release):
                    return target
                if self._usable(target) and int(release.split(".")[0]) < 8:
                    # SDK tarball supplied launcher + bare web/index.html but pyapp
                    # runtime files are absent (or an older partial cache). Repair
                    # only web/ inside the SDK preparation job step.
                    work = Path(tempfile.mkdtemp(prefix=f".{release}-web-", dir=self.cache_root))
                    try:
                        web_archive = work / "web.zip"
                        self._download(
                            f"https://www.renpy.org/dl/{release}/renpy-{release}-web.zip",
                            web_archive,
                            cancel_event,
                        )
                        staged_web = work / "web"
                        _extract_web(web_archive, staged_web)
                        for required in ("index.js", "index.wasm", "hash.txt"):
                            if not (staged_web / required).is_file():
                                raise RuntimeError(f"Downloaded pyapp web runtime missing {required}")
                        web_dir = target / "web"
                        old_web = target / ".web-old"
                        if old_web.exists():
                            shutil.rmtree(old_web)
                        if web_dir.exists():
                            web_dir.rename(old_web)
                        try:
                            staged_web.rename(web_dir)
                        except Exception:
                            if old_web.exists() and not web_dir.exists():
                                old_web.rename(web_dir)
                            raise
                        if old_web.exists():
                            shutil.rmtree(old_web, ignore_errors=True)
                        if self._web_complete(target, release):
                            logger.info("Repaired pyapp web runtime for cached Ren'Py SDK %s", release)
                            return target
                    finally:
                        shutil.rmtree(work, ignore_errors=True)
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

                    modern_shell = (payload / "web" / "renpy.js").is_file()
                    for name in ("index.html", "web-presplash.webp"):
                        custom = self.default_path / "web" / name
                        if custom.is_file() and (name != "index.html" or modern_shell):
                            shutil.copy2(custom, payload / "web" / name)

                    _copy_live2d_support(self.default_path, payload)

                    if cancel_event and cancel_event.is_set():
                        raise SDKPreparationCancelled("SDK preparation was cancelled")
                    launcher = payload / "renpy.sh"
                    if launcher.is_file():
                        launcher.chmod(launcher.stat().st_mode | 0o111)
                    if not self._web_complete(payload, release):
                        raise RuntimeError("Downloaded SDK or web platform is incomplete")
                    if target.exists():
                        if self._usable(target):
                            return target
                        shutil.rmtree(target)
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
