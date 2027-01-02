"""Pristine SDK web shell restoration for template-based shell builds.

Under template shell hooks, the builder writes `index.html` into staged build
output and never mutates `/renpy-sdk/web`. Existing volumes may still carry the
custom `index_mod.html` previously copied by `docker-entrypoint.sh`; this module
restores a verified pristine upstream `index.html` from a local backup or the
official `-web.zip` download, without touching versioned SDK caches.
"""

from __future__ import annotations

import io
import json
import os
import urllib.request
import zipfile
from pathlib import Path


def is_vnm_custom_index(text: str) -> bool:
    """Detect VNoctis `index_mod.html` content previously written into the SDK."""
    return "vnm-save-export-note" in text or "#statusRow" in text


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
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


def default_fetch_web_zip(release: str) -> bytes:
    url = f"https://www.renpy.org/dl/{release}/renpy-{release}-web.zip"
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read()


def _extract_from_web_zip(blob: bytes, filename: str) -> bytes | None:
    with zipfile.ZipFile(io.BytesIO(blob)) as archive:
        for info in archive.infolist():
            parts = info.filename.replace("\\", "/").split("/")
            if info.is_dir() or len(parts) > 2 or parts[-1] != filename:
                continue
            return archive.read(info)
    return None


def ensure_pristine_web(sdk_root: str | Path, release: str, downloader=None) -> dict:
    """Ensure `<sdk>/web/index.html` is the pristine upstream template (idempotent)."""
    sdk = Path(sdk_root)
    web = sdk / "web"
    index_path = web / "index.html"
    if not web.is_dir():
        return {"changed": False, "reason": "no-web-directory"}
    if not release or not release.replace(".", "").isdigit():
        return {"changed": False, "reason": "invalid-release"}

    store = sdk / ".vnm-pristine-web"
    meta_path = store / f"{release}.json"
    stored_index = store / f"{release}-index.html"
    stored_presplash_name: str | None = None
    meta: dict = {}
    if meta_path.is_file():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            stored_presplash_name = meta.get("presplashName")
        except (OSError, json.JSONDecodeError):
            meta = {}

    current_bytes = index_path.read_bytes() if index_path.is_file() else b""
    try:
        current_text = current_bytes.decode("utf-8")
    except UnicodeDecodeError:
        current_text = ""

    if current_text and not is_vnm_custom_index(current_text):
        # Already upstream-shaped: remember it locally for future offline repair.
        if not stored_index.is_file():
            _atomic_write_bytes(stored_index, current_bytes)
            meta["indexSha"] = _sha8(current_bytes)
            presplash_candidates = sorted(web.glob("web-presplash.*"))
            if presplash_candidates:
                presplash = presplash_candidates[0]
                stored_presplash_name = presplash.name
                _atomic_write_bytes(store / f"{release}-{presplash.name}", presplash.read_bytes())
                meta["presplashName"] = presplash.name
            _atomic_write_bytes(meta_path, json.dumps(meta).encode("utf-8"))
        return {"changed": False, "reason": "already-pristine"}

    # Custom or missing index: restore from local backup first, else official web.zip.
    presplash_bytes = None
    if stored_presplash_name and (store / f"{release}-{stored_presplash_name}").is_file():
        presplash_bytes = (store / f"{release}-{stored_presplash_name}").read_bytes()

    if stored_index.is_file():
        _atomic_write_bytes(index_path, stored_index.read_bytes())
        if presplash_bytes and stored_presplash_name:
            _atomic_write_bytes(web / stored_presplash_name, presplash_bytes)
        return {"changed": True, "source": "local-backup"}

    try:
        blob = (downloader or default_fetch_web_zip)(release)
        upstream_index = _extract_from_web_zip(blob, "index.html")
        if not upstream_index:
            raise RuntimeError("web.zip did not contain index.html")
        _atomic_write_bytes(stored_index, upstream_index)
        for candidate in ("web-presplash.webp", "web-presplash.png", "web-presplash.jpg"):
            data = _extract_from_web_zip(blob, candidate)
            if data:
                stored_presplash_name = candidate
                _atomic_write_bytes(store / f"{release}-{candidate}", data)
                presplash_bytes = data
                break
        _atomic_write_bytes(meta_path, json.dumps({"presplashName": stored_presplash_name}).encode("utf-8"))
    except Exception as exc:
        # Never fail container startup on a network outage; staged shell builds
        # do not depend on SDK web/index.html, and legacy rollback re-copies its own.
        return {"changed": False, "warning": f"pristine restore deferred: {str(exc)[:200]}"}

    _atomic_write_bytes(index_path, stored_index.read_bytes())
    if presplash_bytes and stored_presplash_name:
        _atomic_write_bytes(web / stored_presplash_name, presplash_bytes)
    return {"changed": True, "source": "web-zip"}


def _sha8(data: bytes) -> str:
    import hashlib
    return hashlib.sha256(data).hexdigest()[:16]


if __name__ == "__main__":
    import sys
    if len(sys.argv) != 4 or sys.argv[1] != "restore":
        print("Usage: sdk_pristine.py restore <sdk_root> <release>", file=sys.stderr)
        sys.exit(2)
    result = ensure_pristine_web(sys.argv[2], sys.argv[3])
    print(json.dumps(result))
