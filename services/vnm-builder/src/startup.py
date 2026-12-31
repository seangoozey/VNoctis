import ast
import hashlib
from pathlib import Path
from startup_web import FINGERPRINTS, HOST_PROFILES, SCREEN_SHA256_852

HOOK_NAME = '_vnm_startup.rpy'
# Module-level constants retained as defaults / test monkeypatch seams.
SCREEN_SHA256 = SCREEN_SHA256_852


def prepare_startup(overlay_path, sdk_path):
    """Preserve the pinned screen preparation algorithm, adding bounded checkpoints."""
    hook = Path(overlay_path) / 'game' / HOOK_NAME
    if any(p.exists() or p.is_symlink() for p in (hook, hook.with_suffix('.rpyc'))):
        raise RuntimeError('Reserved startup adapter script already exists')
    sdk_root = Path(sdk_path)
    try:
        screen_bytes = (sdk_root / 'renpy/display/screen.py').read_bytes()
        web_raw = {name: (sdk_root / 'web' / name).read_bytes() for name in ('renpy.js', 'renpy-pre.js')}
    except OSError:
        return False
    screen_norm = screen_bytes.decode('utf-8').replace('\r\n', '\n').replace('\r', '\n').encode('utf-8')
    screen_sha = hashlib.sha256(screen_norm).hexdigest()
    web_hashes = {name: hashlib.sha256(data).hexdigest() for name, data in web_raw.items()}
    profile = None
    for candidate in HOST_PROFILES.values():
        if candidate['screenSha256'] == screen_sha and candidate['fingerprints'] == web_hashes:
            profile = candidate
            break
    if profile is None and screen_sha == SCREEN_SHA256 and all(FINGERPRINTS.get(k) == v for k, v in web_hashes.items()):
        # Legacy monkeypatched SCREEN_SHA256 / FINGERPRINTS test seam defaults to 8.5.2 tuple.
        profile = {'versionTuple': (8, 5, 2, 26010301)}
    if profile is None:
        return False
    source = screen_norm.decode('utf-8')
    function = next((n for n in ast.parse(source).body if isinstance(n, ast.FunctionDef) and n.name == 'prepare_screens'), None)
    if function is None:
        return False
    loop = next((n for n in ast.walk(function) if isinstance(n, ast.For) and ast.unparse(n.iter) == 'sorted_variants()'), None)
    if loop is None:
        return False
    # Keep variant sorting, prediction state, ATL compilation and cycle detection intact.
    loop.body.append(ast.parse('_vnm_startup_checkpoint()').body[0])
    function.name = '_vnm_prepare_screens'
    header = []
    for line in source.splitlines():
        if line.strip() and not line.startswith('#'):
            break
        header.append(line)
    replacement = '\n'.join(header) + '\n' + ast.unparse(ast.fix_missing_locations(function))
    adapter = Path(__file__).with_name('startup_adapter.py').read_text(encoding='utf-8')
    adapter = ('_vnm_expected_version_tuple = ' + repr(tuple(profile['versionTuple'])) + '\n'
               + '_replacement = ' + repr(replacement) + '\n' + adapter)
    hook.parent.mkdir(parents=True, exist_ok=True)
    hook.write_text('python early:\n'
        '    import sys as _vnm_startup_sys\n    import types as _vnm_startup_types\n'
        '    _vnm_startup_module = _vnm_startup_types.ModuleType("vnm_startup_adapter")\n'
        '    _vnm_startup_sys.modules["vnm_startup_adapter"] = _vnm_startup_module\n'
        '    exec(' + repr(adapter) + ', _vnm_startup_module.__dict__)\n'
        'init -999 python:\n    __import__("sys").modules["vnm_startup_adapter"].install()\n', encoding='utf-8')
    return True
