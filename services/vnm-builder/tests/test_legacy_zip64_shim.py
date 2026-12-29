import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import compatibility
from compatibility import _LEGACY_WEB_BUILD_SHIM


class LegacyZip64ShimTests(unittest.TestCase):
    def _run_command(self, build_web_fn, destination: str):
        early = _LEGACY_WEB_BUILD_SHIM.split("python early:\n", 1)[1].split("\ninit python:", 1)[0]
        early_body = "\n".join(line[4:] for line in early.splitlines() if line.strip())
        sys.modules.pop("webserver", None)
        exec(early_body, {})

        init_part = _LEGACY_WEB_BUILD_SHIM.split("init python:\n", 1)[1]
        body = "\n".join(line[4:] for line in init_part.splitlines() if line.strip())

        fake_renpy = SimpleNamespace(
            arguments=SimpleNamespace(
                ArgumentParser=lambda: SimpleNamespace(
                    add_argument=lambda *a, **k: None,
                    parse_args=lambda: SimpleNamespace(
                        web_project="/proj", launch=False, destination=destination
                    ),
                ),
                register_command=lambda name, fn: None,
            )
        )
        ns = {
            "renpy": fake_renpy,
            "project": SimpleNamespace(Project=lambda p: SimpleNamespace(path=p)),
            "build_web": build_web_fn,
            "WEB_PATH": "/fake/web",
            "os": __import__("os"),
            "get_web_destination": lambda proj: "/orig/dest",
        }
        exec(body, ns)
        return ns, fake_renpy, body

    def test_zip64_enabled_during_build_and_restored_after(self):
        orig_cls = zipfile.ZipFile
        seen = {}

        def fake_build_web(p, gui):
            with zipfile.ZipFile(Path(seen["dest"]) / "out.zip", "w") as zf:
                seen["allowZip64"] = getattr(zf, "_allowZip64", None)
                zf.writestr("hello.txt", "world")

        with tempfile.TemporaryDirectory() as d:
            seen["dest"] = d
            ns, fake_renpy, _ = self._run_command(fake_build_web, d)
            fn = ns["vnm_legacy_web_build_command"]
            self.assertIs(zipfile.ZipFile, orig_cls, "ZipFile not swapped before run")
            fn()
            self.assertIs(zipfile.ZipFile, orig_cls, "ZipFile not restored after success")
            self.assertIs(seen["allowZip64"], True)
            self.assertEqual(ns["get_web_destination"]("/orig"), "/orig/dest")

    def test_zip64_restored_on_exception(self):
        orig_cls = zipfile.ZipFile

        def failing_build(p, gui):
            raise RuntimeError("boom")

        with tempfile.TemporaryDirectory() as d:
            ns, fake_renpy, _ = self._run_command(failing_build, d)
            fn = ns["vnm_legacy_web_build_command"]
            with self.assertRaises(RuntimeError):
                fn()
            self.assertIs(zipfile.ZipFile, orig_cls, "ZipFile not restored on exception")
            self.assertEqual(ns["get_web_destination"]("/x"), "/orig/dest")


if __name__ == "__main__":
    unittest.main()
