"""Loading-only scheduling for researched, fingerprint-pinned Ren'Py web runtimes."""
import hashlib
from pathlib import Path

SLEEP_852 = 'var _emscripten_sleep=ms=>Asyncify.handleSleep(wakeUp=>safeSetTimeout(wakeUp,ms));'
REPLACEMENT_852 = 'var _emscripten_sleep=ms=>Asyncify.handleSleep(wakeUp=>{if(ms===0&&(window.vnmStartupLoading||window.vnmPreparingInterface))window.vnmStartupYield(()=>callUserCallback(wakeUp));else safeSetTimeout(wakeUp,ms)});'

SLEEP_862 = 'var _emscripten_sleep=function(ms){let innerFunc=()=>new Promise(resolve=>setTimeout(resolve,ms));return Asyncify.handleAsync(innerFunc)};_emscripten_sleep.isAsync=true;'
REPLACEMENT_862 = 'var _emscripten_sleep=function(ms){let innerFunc=()=>new Promise(resolve=>{if(ms===0&&(window.vnmStartupLoading||window.vnmPreparingInterface))window.vnmStartupYield(resolve);else setTimeout(resolve,ms)});return Asyncify.handleAsync(innerFunc)};_emscripten_sleep.isAsync=true;'

# Backwards-compatible module-level constants (8.5.2 profile).
SLEEP = SLEEP_852
REPLACEMENT = REPLACEMENT_852
FINGERPRINTS = {
    'renpy.js': '1d1dd6c49a2c31499f2288806162a2de981c2a183186acf3ca2be0f1be7658cd',
    'renpy-pre.js': 'aef6c9d0aee065bc33e19c5e0cbea4d3e1fd0d1abc08fecc30c1a2a1212c3820',
}
SCREEN_SHA256_852 = '56dfe3568afc1dcba0ce48a64493ba65cff747a83d32b1ec5da26594bff964e6'
SCREEN_SHA256_862 = '3f2d0cab1c6e95174a9d12f22c22db322efe5677b2e73fa9cd49a07ab8432853'

HOST_PROFILES = {
    "8.5.2": {
        "engine": "8.5.2.26010301",
        "versionTuple": (8, 5, 2, 26010301),
        "screenSha256": SCREEN_SHA256_852,
        "fingerprints": dict(FINGERPRINTS),
        "sleep": SLEEP_852,
        "replacement": REPLACEMENT_852,
    },
    "8.6.2": {
        "engine": "8.6.2.26112614",
        "versionTuple": (8, 6, 2, 26112614),
        "screenSha256": SCREEN_SHA256_862,
        "fingerprints": {
            'renpy.js': '92d2c3a763bffbcd50cfab234d2d198933562fcc46694850fcd430817defe0cd',
            'renpy-pre.js': '2d41bb1a19df62a12fc9514e9c13edefe4a66222688b930588814cc331177440',
        },
        "sleep": SLEEP_862,
        "replacement": REPLACEMENT_862,
    },
}

BOOTSTRAP = '''// VNoctis: finite startup work uses message tasks, not chained timers.
window.vnmStartupSupported = true;
window.vnmStartupLoading = true;
(() => {
    const channel = new MessageChannel();
    const pending = [];
    channel.port1.onmessage = () => { const callback = pending.shift(); if (callback) callback(); };
    window.vnmStartupYield = callback => { pending.push(callback); channel.port2.postMessage(0); };
})();
'''

PRESPLASH_HOOK = 'window.presplashEnd = () => {'


def match_full_host_profile(read_bytes):
    """Match screen.py + web runtime fingerprints via read_bytes(rel_path) -> bytes|None."""
    screen = read_bytes("renpy/display/screen.py")
    if not screen:
        return None
    screen_sha = hashlib.sha256(screen).hexdigest()
    web_hashes = {}
    for name in ("renpy.js", "renpy-pre.js"):
        data = read_bytes(f"web/{name}")
        if not data:
            return None
        web_hashes[name] = hashlib.sha256(data).hexdigest()
    for profile in HOST_PROFILES.values():
        if profile["screenSha256"] == screen_sha and profile["fingerprints"] == web_hashes:
            return profile
    return None


def _runtime_profile_for_hashes(renpy_js_bytes: bytes, renpy_pre_bytes: bytes):
    js_sha = hashlib.sha256(renpy_js_bytes).hexdigest()
    pre_sha = hashlib.sha256(renpy_pre_bytes).hexdigest()
    for profile in HOST_PROFILES.values():
        if profile["fingerprints"].get("renpy.js") == js_sha and profile["fingerprints"].get("renpy-pre.js") == pre_sha:
            return profile
    # Legacy monkeypatched FINGERPRINTS/SLEEP test seam uses the 8.5.2 sleep anchor.
    if FINGERPRINTS.get("renpy.js") == js_sha and FINGERPRINTS.get("renpy-pre.js") == pre_sha:
        return {
            "fingerprints": FINGERPRINTS, "sleep": SLEEP, "replacement": REPLACEMENT,
        }
    return None


def publish_startup_scheduler(output_path):
    root = Path(output_path)
    raw = {}
    for name in ("renpy.js", "renpy-pre.js"):
        try:
            raw[name] = (root / name).read_bytes()
        except OSError:
            return False
    profile = _runtime_profile_for_hashes(raw["renpy.js"], raw["renpy-pre.js"])
    if profile is None:
        return False
    sources = {name: data.decode('utf-8') for name, data in raw.items()}
    sleep = profile["sleep"]
    if sources['renpy.js'].count(sleep) != 1 or sources['renpy-pre.js'].count(PRESPLASH_HOOK) != 1:
        return False
    runtime = BOOTSTRAP + sources['renpy.js'].replace(sleep, profile["replacement"], 1)
    pre = sources['renpy-pre.js'].replace(PRESPLASH_HOOK,
        'window.presplashEnd = () => {\n        window.vnmStartupLoading = false;', 1)
    (root / 'renpy.js').write_text(runtime, encoding='utf-8', newline='')
    (root / 'renpy-pre.js').write_text(pre, encoding='utf-8', newline='')
    return True
