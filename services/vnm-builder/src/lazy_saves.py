"""Generate the save-location adapter only for researched, fingerprint-pinned SDKs."""
import ast
import hashlib
import json
import zipfile
from pathlib import Path

HOOK_NAME = "_vnm_lazy_saves.rpy"

HOST_PROFILES = {
    "8.5.2": {
        "engine": "8.5.2.26010301",
        "versionTuple": (8, 5, 2, 26010301),
        "fingerprints": {
            "loadsave": "70cd82d5fc2245f647306951ac2ed1a1426f7dc23b3ee8ebb2f5236ec32a34e1",
            "savelocation": "e0b32aab4127325a307a8396b6a9b636781161fd23d595127e668d784342b85c",
        },
    },
    "8.6.2": {
        "engine": "8.6.2.26112614",
        "versionTuple": (8, 6, 2, 26112614),
        "fingerprints": {
            "loadsave": "8f10e404a851226e02e647096459342d169423e73dcfb66fe95eda4fd536f966",
            "savelocation": "928b76667c639b51817c34a002e72fbb1bd1125046866ab00bd1745b879fa6c1",
        },
    },
}

# Module-level seams retained for compatibility with existing tests and callers.
FINGERPRINTS = dict(HOST_PROFILES["8.5.2"]["fingerprints"])
MARKER = '<script>window.__VNM_SAVE_ADAPTER__={version:1,engine:"8.5.2.26010301"};</script>'


def build_marker(engine: str) -> str:
    return '<script>window.__VNM_SAVE_ADAPTER__={version:1,engine:' + json.dumps(str(engine)) + '};</script>'


def profile_for_hashes(loadsave_sha: str, savelocation_sha: str):
    for profile in HOST_PROFILES.values():
        fp = profile["fingerprints"]
        if fp["loadsave"] == loadsave_sha and fp["savelocation"] == savelocation_sha:
            return profile
    return None


def match_host_sdk_files(read_bytes):
    """Match a profile using read_bytes(rel_path) -> bytes|None for host SDK files."""
    hashes = {}
    for name in ("loadsave", "savelocation"):
        data = read_bytes(f"renpy/{name}.py")
        if not data:
            return None
        hashes[name] = hashlib.sha256(data).hexdigest()
    return profile_for_hashes(hashes["loadsave"], hashes["savelocation"])


def prepare_lazy_saves(overlay_path, sdk_path):
    hook = Path(overlay_path) / "game" / HOOK_NAME
    if hook.exists() or hook.is_symlink() or hook.with_suffix('.rpyc').exists() or hook.with_suffix('.rpyc').is_symlink():
        raise RuntimeError("Reserved lazy-save adapter script already exists")
    raw: dict[str, bytes] = {}
    hashes: dict[str, str] = {}
    for name in ("loadsave", "savelocation"):
        try:
            data = (Path(sdk_path) / "renpy" / (name + ".py")).read_bytes()
        except OSError:
            return False
        raw[name] = data.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n").encode("utf-8")
        hashes[name] = hashlib.sha256(raw[name]).hexdigest()
    profile = profile_for_hashes(hashes["loadsave"], hashes["savelocation"])
    if profile is None and FINGERPRINTS.get("loadsave") == hashes["loadsave"] and FINGERPRINTS.get("savelocation") == hashes["savelocation"]:
        # Legacy monkeypatched FINGERPRINTS test seam defaults to the 8.5.2 tuple.
        profile = {"engine": "8.5.2.26010301", "versionTuple": (8, 5, 2, 26010301), "fingerprints": FINGERPRINTS}
    if profile is None:
        return False
    sources = {name: raw[name].decode("utf-8") for name in ("loadsave", "savelocation")}
    boundaries = []
    for node in ast.parse(sources['loadsave']).body:
        if isinstance(node, ast.FunctionDef) and node.name in ('load', 'get_save_data'):
            node.body = [ast.Try(body=node.body, handlers=[ast.ExceptHandler(
                type=ast.Name(id='_vnm_save_cancelled', ctx=ast.Load()), name=None,
                body=[ast.Return(value=ast.Constant(value=None))])], orelse=[], finalbody=[])]
            boundaries.append(ast.unparse(ast.fix_missing_locations(node)))
    if len(boundaries) != 2:
        return False
    adapter = Path(__file__).with_name('save_adapter.py').read_text(encoding='utf-8')
    adapter = ('_vnm_expected_version_tuple = ' + repr(tuple(profile["versionTuple"])) + '\n'
               + '_vnm_boundaries = ' + repr(boundaries) + '\n' + adapter)
    hook.parent.mkdir(parents=True, exist_ok=True)
    hook.write_text('python early:\n'
        '    import sys as _vnm_sys\n    import types as _vnm_types\n'
        '    _vnm_module = _vnm_types.ModuleType("vnm_save_adapter")\n'
        '    _vnm_sys.modules["vnm_save_adapter"] = _vnm_module\n'
        '    exec(' + repr(adapter) + ', _vnm_module.__dict__)\n', encoding='utf-8')
    return True


def publish_lazy_marker(index_file, engine: str = "8.5.2.26010301"):
    path = Path(index_file)
    try:
        with zipfile.ZipFile(path.with_name('game.zip')) as archive:
            if archive.getinfo('game/' + HOOK_NAME.replace('.rpy', '.rpyc')).file_size <= 0:
                return False
    except (OSError, KeyError, zipfile.BadZipFile):
        return False
    text = path.read_text(encoding='utf-8')
    if '<head>' not in text:
        return False
    if '__VNM_SAVE_ADAPTER__' in text:
        raise RuntimeError('Cannot publish lazy-save capability in this web index')
    path.write_text(text.replace('<head>', '<head>' + build_marker(engine or "8.5.2.26010301"), 1), encoding='utf-8')
    return True
