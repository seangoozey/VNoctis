"""Tests for non-executing .rpyc AST fingerprint and lane host compatibility guards."""

from __future__ import annotations

import os
from pathlib import Path
import pickle
import struct
import sys
import tempfile
import types
import unittest
from unittest import mock
import zlib

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from preflight import scan_game_preflight  # noqa: E402
from rpyc_ast import (  # noqa: E402
    assert_host_can_load_rpyc,
    game_engine_too_new_reason,
    inspect_rpyc_bytes,
    scan_game_tree_rpyc,
)


def _make_pyexpr_class():
    pkg = types.ModuleType("renpy")
    pkg.__path__ = []
    mod = types.ModuleType("renpy.astsupport")

    class FakePyExpr(str):
        def __new__(cls, s, *rest):
            return str.__new__(cls, s)

        def __reduce__(self):
            return (FakePyExpr, (str(self), "game/x.rpy", 10, self.py, 12345, 4))

    FakePyExpr.__module__ = "renpy.astsupport"
    FakePyExpr.__name__ = "PyExpr"
    FakePyExpr.__qualname__ = "PyExpr"
    mod.PyExpr = FakePyExpr
    pkg.astsupport = mod
    return pkg, mod, FakePyExpr


def _build_rpyc2(slots: list[tuple[int, bytes]]) -> bytes:
    blobs = [(slot, zlib.compress(data)) for slot, data in slots]
    header = bytearray(b"RENPY RPC2")
    pos = 10 + 12 * (len(blobs) + 1)
    body = bytearray()
    for slot, comp in blobs:
        off = pos + len(body)
        header.extend(struct.pack("<III", slot, off, len(comp)))
        body.extend(comp)
    header.extend(struct.pack("<III", 0, 0, 0))
    return bytes(header + body)


def _synthetic_pyexpr_rpyc(py_values: list[int], protocol: int = 5, sources: list[str] | None = None) -> bytes:
    pkg, mod, cls = _make_pyexpr_class()
    with mock.patch.dict(sys.modules, {"renpy": pkg, "renpy.astsupport": mod}):
        exprs = []
        for idx, py in enumerate(py_values):
            e = cls(sources[idx] if sources is not None and idx < len(sources) else f"expr_{idx}")
            e.py = py
            exprs.append(e)
        data = pickle.dumps(({"version": 5003000}, exprs), protocol=protocol)
    return _build_rpyc2([(2, data), (1, data)])


def _write_rpa(path: Path, entries: dict[str, bytes]) -> None:
    key = 0x1234ABCD
    index = {}
    offset = 64
    chunks = bytearray(b"\x00" * 64)
    for name, raw in entries.items():
        index[name] = [(offset ^ key, len(raw) ^ key, b"")]
        chunks.extend(raw)
        offset += len(raw)
    index_offset = len(chunks)
    chunks.extend(zlib.compress(pickle.dumps(index, protocol=2)))
    header = f"RPA-3.0 {index_offset:016x} {key:08x}\n".encode("ascii")
    chunks[:len(header)] = header
    path.write_bytes(bytes(chunks))


class _SdkManagerStub:
    def cached(self, _release):
        return None

    def live2d_support_status(self):
        return {"web": True}


class _BuilderStub:
    def __init__(self, root: Path, game_version: str):
        sdk_dir = root / "default-sdk"
        sdk_dir.mkdir(exist_ok=True)
        self.sdk_path = sdk_dir
        self.sdk_version = "8.5.2.26010301"
        self.patch_storage_path = root / "patches"
        self.sdk_manager = _SdkManagerStub()
        self.game_version = game_version

    def game_sdk_status(self, _game_path, target_override=None):
        target = target_override or "8.5.2"
        return {
            "targetRelease": target,
            "release": target,
            "policy": "game-override",
            "gameVersion": self.game_version,
        }


PLUGIN_ENV = {
    "WEB_PLUGIN_REGISTRY": "true",
    "WEB_TEMPLATE_SHELL_HOOKS": "true",
    "WEB_LANE_ROUTING": "true",
}


class PyExprScannerTests(unittest.TestCase):
    def test_pyexpr_py_values_exact_across_protocols(self):
        for proto in (2, 4, 5):
            raw = _synthetic_pyexpr_rpyc([3] * 40 + [131] * 10, protocol=proto)
            s = inspect_rpyc_bytes(raw)
            self.assertEqual(s["pyExprCount"], 50)
            self.assertEqual(dict(s["pyValues"]), {3: 40, 131: 10})
            self.assertEqual(dict(s["argLengths"]), {6: 50})
            self.assertEqual(s["strictPyCount"], 10)
            self.assertEqual(s["maxProtocol"], proto)

    def test_host_pyexpr_compatibility_rules(self):
        mixed = _synthetic_pyexpr_rpyc([3, 131, 130], protocol=5)
        s = inspect_rpyc_bytes(mixed)
        from rpyc_ast import summarize_rpyc_collection
        summary = summarize_rpyc_collection([("game/a.rpyc", s)], {"game/a.rpyc"}, {"game/a.rpyc"}, "8.5.2")
        self.assertFalse(summary["hostCompatible"])
        summary_86 = summarize_rpyc_collection([("game/a.rpyc", s)], {"game/a.rpyc"}, {"game/a.rpyc"}, "8.6.2")
        self.assertTrue(summary_86["hostCompatible"])

        py2_proto5 = summarize_rpyc_collection(
            [("game/a.rpyc", inspect_rpyc_bytes(_synthetic_pyexpr_rpyc([3], protocol=5)))],
            {"game/a.rpyc"}, {"game/a.rpyc"}, "7.6.3",
        )
        self.assertFalse(py2_proto5["hostCompatible"])
        self.assertIn("protocol 5", " ".join(py2_proto5["reasons"]))

    def test_tree_scan_counts_compiled_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            game = Path(tmp) / "game"
            game.mkdir()
            raw = _synthetic_pyexpr_rpyc([3], protocol=5)
            (game / "only.rpyc").write_bytes(raw)
            (game / "both.rpyc").write_bytes(raw)
            (game / "both.rpy").write_text("label both:\n    return\n", encoding="utf-8")
            summary = scan_game_tree_rpyc(game, "8.6.2", "py3-modern")
            self.assertEqual(summary["rpycCount"], 2)
            self.assertEqual(summary["compiledOnlyCount"], 1)
            self.assertTrue(summary["hostCompatible"])


class PreflightRpycGuardTests(unittest.TestCase):
    def test_py862_compiled_only_game_blocked_on_852_allowed_on_862(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "renpy").mkdir()
            (root / "renpy" / "__init__.py").write_text('version = "8.6.2.26112614"\n', encoding="utf-8")
            (root / "game").mkdir()
            (root / "game" / "after_load.rpyc").write_bytes(_synthetic_pyexpr_rpyc([3, 131], protocol=5))
            builder = _BuilderStub(root, "8.6.2.26112614")

            with mock.patch.dict(os.environ, {**PLUGIN_ENV, "PY3_MODERN_HOST_SDK": "8.5.2"}):
                blocked = scan_game_preflight(builder, str(root), lane_override="py3-modern")
            self.assertTrue(blocked["buildBlocked"])
            self.assertEqual(blocked["riskLevel"], "incompatible")
            self.assertFalse(blocked["checks"]["rpycAst"]["hostCompatible"])
            self.assertEqual(blocked["checks"]["rpycAst"]["compiledOnlyCount"], 1)
            codes = {f["code"] for f in blocked["findings"]}
            self.assertIn("py3-host-below-game-engine", codes)
            self.assertIn("rpyc-ast-host-incompatible", codes)

            with mock.patch.dict(os.environ, {**PLUGIN_ENV, "PY3_MODERN_HOST_SDK": "8.6.2"}):
                allowed = scan_game_preflight(builder, str(root), lane_override="py3-modern")
            self.assertFalse(allowed["buildBlocked"])
            self.assertEqual(allowed["targetRelease"], "8.6.2")
            self.assertTrue(allowed["checks"]["rpycAst"]["hostCompatible"])
            self.assertEqual(allowed["checks"]["rpycAst"]["compiledOnlyCount"], 1)

    def test_newer_py3_engine_rejected_even_when_pyexpr_values_match_host(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "renpy").mkdir()
            (root / "renpy" / "__init__.py").write_text('version = "8.7.1.27010101"\n', encoding="utf-8")
            (root / "game").mkdir()
            (root / "game" / "script.rpyc").write_bytes(_synthetic_pyexpr_rpyc([3, 3], protocol=5))
            builder = _BuilderStub(root, "8.7.1.27010101")
            with mock.patch.dict(os.environ, {**PLUGIN_ENV, "PY3_MODERN_HOST_SDK": "8.6.2"}):
                report = scan_game_preflight(builder, str(root), lane_override="py3-modern")
            self.assertTrue(report["buildBlocked"])
            self.assertTrue(report["checks"]["rpycAst"]["hostCompatible"])
            codes = {f["code"] for f in report["findings"]}
            self.assertIn("py3-host-below-game-engine", codes)
            self.assertNotIn("rpyc-ast-host-incompatible", codes)

    def test_rpa_archived_compiled_only_rpyc_is_scanned(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "renpy").mkdir()
            (root / "renpy" / "__init__.py").write_text('version = "8.5.3.26051504"\n', encoding="utf-8")
            (root / "game").mkdir()
            rpyc = _synthetic_pyexpr_rpyc([3, 131], protocol=5)
            _write_rpa(root / "game" / "scripts.rpa", {"after_load.rpyc": rpyc, "after_load.rpy": b"label start:\n    return\n"})
            # Archive has .rpy sibling -> compiledOnly 0; strip .rpy from archive to test true .rpyc-only.
            _write_rpa(root / "game" / "scripts.rpa", {"after_load.rpyc": rpyc})
            builder = _BuilderStub(root, "8.5.3.26051504")
            with mock.patch.dict(os.environ, {**PLUGIN_ENV, "PY3_MODERN_HOST_SDK": "8.5.2"}):
                report = scan_game_preflight(builder, str(root), lane_override="py3-modern")
            self.assertEqual(report["checks"]["rpycAst"]["rpycCount"], 1)
            self.assertEqual(report["checks"]["rpycAst"]["compiledOnlyCount"], 1)
            self.assertFalse(report["checks"]["rpycAst"]["hostCompatible"])
            self.assertTrue(report["buildBlocked"])

    def test_py2_setdefaultencoding_symbol_detected_in_compiled_only_rpyc(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "renpy").mkdir()
            (root / "renpy" / "__init__.py").write_text('version = "8.3.2.24090902"\n', encoding="utf-8")
            (root / "game").mkdir()
            raw = _synthetic_pyexpr_rpyc([3], protocol=2, sources=["sys.setdefaultencoding('utf-8')"])
            (root / "game" / "dynamicimages.rpyc").write_bytes(raw)
            builder = _BuilderStub(root, "8.3.2.24090902")

            s = inspect_rpyc_bytes(raw)
            self.assertEqual(s["py2LegacySymbols"].get("setdefaultencoding"), 1)

            with mock.patch.dict(os.environ, {**PLUGIN_ENV, "PY3_MODERN_HOST_SDK": "8.6.2"}):
                report = scan_game_preflight(builder, str(root), lane_override="py3-modern")
            self.assertEqual(report["checks"]["rpycAst"]["py2LegacySymbols"], {"setdefaultencoding": 1})
            self.assertEqual(report["checks"]["rpycAst"]["py2LegacySymbolFiles"], ["game/dynamicimages.rpyc"])
            matches = [f for f in report["findings"] if f["code"] == "py2-setdefaultencoding-in-rpyc"]
            self.assertEqual(len(matches), 1)
            self.assertEqual(matches[0]["level"], "low")
            self.assertFalse(report["buildBlocked"])

    def test_assert_host_can_load_rpyc_and_engine_helper(self):
        self.assertIsNone(game_engine_too_new_reason("8.6.2.26112614", "8.6.2", "py3-modern"))
        self.assertIsNotNone(game_engine_too_new_reason("8.7.0.1", "8.6.2", "py3-modern"))
        self.assertIsNone(game_engine_too_new_reason("8.7.0.1", "8.6.2", "py2-pyapp"))
        summary = {"hostCompatible": True}
        assert_host_can_load_rpyc(summary, "8.6.2.26112614", "8.6.2", "py3-modern")
        with self.assertRaises(RuntimeError):
            assert_host_can_load_rpyc(summary, "8.7.0", "8.6.2", "py3-modern")
        bad_summary = {"hostCompatible": False, "reasons": ["py=131 rejected"]}
        with self.assertRaisesRegex(RuntimeError, r"py=131 rejected"):
            assert_host_can_load_rpyc(bad_summary, None, "8.5.2", "py3-modern")


if __name__ == "__main__":
    unittest.main()
