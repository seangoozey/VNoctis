from __future__ import annotations

import asyncio
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
ENTRYPOINT = ROOT / "docker-entrypoint.sh"


def _sh() -> str | None:
    return shutil.which("sh")


@unittest.skipIf(os.name == "nt", "POSIX entrypoint script tested on Linux builder container")
class ReleaseNormalizerTests(unittest.TestCase):
    def test_vnm_sdk_release_version_accepts_3_and_4_part_only(self):
        sh = _sh()
        self.assertIsNotNone(sh, "sh is required for entrypoint tests")
        script_text = ENTRYPOINT.read_text(encoding="utf-8").replace("\r\n", "\n")
        match = re.search(r"vnm_sdk_release_version\(\) \{.*?\n\}", script_text, re.S)
        self.assertIsNotNone(match, "vnm_sdk_release_version function not found")
        fn = match.group(0)
        valid = {
            "8.6.2": "8.6.2",
            "8.6.2.26112614": "8.6.2",
            "  8.5.2  ": "8.5.2",
            "7.6.3.23091805": "7.6.3",
        }
        for raw, expected in valid.items():
            proc = subprocess.run([sh, "-c", f'{fn}\nvnm_sdk_release_version "$1"', "sh", raw], capture_output=True, text=True)
            self.assertEqual(proc.returncode, 0, f"failed for {raw!r}: {proc.stderr}")
            self.assertEqual(proc.stdout, expected)
        for bad in ("", "8.6", "latest", "8.6.2; touch /tmp/pwn", "8.6.2.1.5", "8..2", "8.6.2. "):
            proc = subprocess.run([sh, "-c", f'{fn}\nvnm_sdk_release_version "$1"', "sh", bad], capture_output=True, text=True)
            self.assertNotEqual(proc.returncode, 0, f"unexpectedly accepted {bad!r}")


@unittest.skipIf(os.name == "nt", "POSIX entrypoint script tested on Linux builder container")
class EntrypointRunTests(unittest.TestCase):
    def setUp(self):
        sh = _sh()
        self.assertIsNotNone(sh, "sh is required for entrypoint tests")
        self.sh = sh
        self.tmp_obj = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp_obj.cleanup)
        self.tmp = Path(self.tmp_obj.name)
        self.sdk_root = self.tmp / "sdk"
        self.app_dir = self.tmp / "app"
        self.app_dir.mkdir()
        self.bin_dir = self.tmp / "bin"
        self.bin_dir.mkdir()

        self.sdk_tar = self.tmp / "fixture-sdk.tar.bz2"
        with tarfile.open(self.sdk_tar, "w:bz2") as tar:
            renpy_sh = self.tmp / "renpy.sh"
            renpy_sh.write_text("#!/bin/sh\necho fake\n", encoding="utf-8")
            init_py = self.tmp / "__init__.py"
            init_py.write_text("version = '8.6.2.26112614'\n", encoding="utf-8")
            tar.add(renpy_sh, arcname="renpy-8.6.2/renpy.sh")
            tar.add(init_py, arcname="renpy-8.6.2/renpy/__init__.py")

        self.web_zip = self.tmp / "fixture-web.zip"
        with zipfile.ZipFile(self.web_zip, "w") as zf:
            zf.writestr("renpy-8.6.2-web/index.html", "<html>upstream</html>")
            zf.writestr("renpy-8.6.2-web/renpy.js", "console.log('ok');")

        curl_log = self.tmp / "curl-urls.txt"
        self.curl_log = curl_log
        stub = self.bin_dir / "curl"
        stub.write_text(
            "#!/bin/sh\n"
            'out=""; url=""; prev=""\n'
            'for arg in "$@"; do\n'
            '  if [ "$prev" = "-o" ]; then out="$arg"; fi\n'
            '  prev="$arg"\n'
            '  case "$arg" in http*) url="$arg" ;; esac\n'
            "done\n"
            'printf "%s\\n" "$url" >> "$CURL_LOG"\n'
            'case "$url" in\n'
            '  *-sdk.tar.bz2) cp "$FIXTURE_SDK_TAR" "$out" ;;\n'
            '  *-web.zip) cp "$FIXTURE_WEB_ZIP" "$out" ;;\n'
            '  *) echo "unexpected url $url" >&2; exit 22 ;;\n'
            "esac\n"
            "exit 0\n",
            encoding="utf-8",
        )
        stub.chmod(0o755)
        self.stub_env = {
            "CURL_LOG": str(curl_log),
            "FIXTURE_SDK_TAR": str(self.sdk_tar),
            "FIXTURE_WEB_ZIP": str(self.web_zip),
        }

    def _run_entrypoint(self, version: str) -> subprocess.CompletedProcess:
        env = dict(os.environ)
        env.update(self.stub_env)
        env.update({
            "PATH": str(self.bin_dir) + os.pathsep + env.get("PATH", ""),
            "VNM_SDK_ROOT": str(self.sdk_root),
            "VNM_APP_DIR": str(self.app_dir),
            "RENPY_SDK_VERSION": version,
            "PUID": "0",
        })
        return subprocess.run(
            [self.sh, str(ENTRYPOINT), "true"],
            env=env, capture_output=True, text=True, timeout=60,
        )

    def test_four_part_version_seeds_from_three_part_urls(self):
        proc = self._run_entrypoint("8.6.2.26112614")
        self.assertEqual(proc.returncode, 0, f"{proc.stdout}\n{proc.stderr}")
        urls = self.curl_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(urls, [
            "https://www.renpy.org/dl/8.6.2/renpy-8.6.2-sdk.tar.bz2",
            "https://www.renpy.org/dl/8.6.2/renpy-8.6.2-web.zip",
        ])
        self.assertTrue((self.sdk_root / "renpy.sh").is_file())
        self.assertTrue((self.sdk_root / "web" / "index.html").is_file())

    def test_three_part_version_seeds_from_three_part_urls(self):
        proc = self._run_entrypoint("8.6.2")
        self.assertEqual(proc.returncode, 0, f"{proc.stdout}\n{proc.stderr}")
        urls = self.curl_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(urls, [
            "https://www.renpy.org/dl/8.6.2/renpy-8.6.2-sdk.tar.bz2",
            "https://www.renpy.org/dl/8.6.2/renpy-8.6.2-web.zip",
        ])

    def test_invalid_version_fails_before_download_when_root_missing(self):
        proc = self._run_entrypoint("latest")
        self.assertNotEqual(proc.returncode, 0)
        combined = proc.stdout + proc.stderr
        self.assertIn("Invalid RENPY_SDK_VERSION", combined)
        self.assertIn("8.6.2", combined)  # example format hint
        self.assertFalse(self.curl_log.exists(), "curl must not be invoked for invalid version")

    def test_populated_root_skips_download_and_explains_env_scope(self):
        (self.sdk_root / "renpy").mkdir(parents=True)
        (self.sdk_root / "renpy" / "__init__.py").write_text("version = '8.5.2.26010301'\n", encoding="utf-8")
        (self.sdk_root / "renpy.sh").write_text("#!/bin/sh\n", encoding="utf-8")
        (self.sdk_root / "web").mkdir()
        (self.sdk_root / "web" / "index.html").write_text("<html>existing</html>", encoding="utf-8")
        proc = self._run_entrypoint("8.6.2")
        self.assertEqual(proc.returncode, 0, f"{proc.stdout}\n{proc.stderr}")
        self.assertFalse(self.curl_log.exists(), "curl must not run when root SDK is already present")
        self.assertIn("already present", proc.stdout)
        self.assertIn("8.5.2.26010301", proc.stdout)
        self.assertIn("ignored on non-empty root", proc.stdout)


class BuildLogScopeLabelTests(unittest.TestCase):
    def test_base_sdk_log_label_names_non_lane_scope(self):
        import sys
        sys.path.insert(0, str(ROOT / "src"))
        import builder as builder_mod

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            sdk = base / "sdk"
            (sdk / "renpy").mkdir(parents=True)
            (sdk / "renpy" / "__init__.py").write_text("version = '8.5.2.26010301'\n", encoding="utf-8")
            game = base / "game"
            (game / "game").mkdir(parents=True)
            builds = base / "builds"
            builds.mkdir()

            inst = builder_mod.RenPyBuilder(str(sdk), str(game.parent), str(builds), "http://127.0.0.1:1")
            logs: list[str] = []

            async def collect(line):
                logs.append(line)

            async def noop_notify(*args, **kwargs):
                return None

            async def stop_before_select(*args, **kwargs):
                raise RuntimeError("stop after header logs")

            inst._notify_api_status = noop_notify
            inst._select_sdk = stop_before_select

            async def run():
                try:
                    await inst.build_game(
                        job_id="job-log-1", game_id="a" * 32, game_path=str(game),
                        log_callback=collect, compress_assets=False,
                    )
                except Exception:
                    pass

            with mock.patch.dict(os.environ, {"WEB_PLUGIN_REGISTRY": "true", "WEB_TEMPLATE_SHELL_HOOKS": "true"}):
                asyncio.run(run())

            joined = "\n".join(logs)
            self.assertIn("Base default SDK version (non-lane builds only): 8.5.2.26010301", joined)
            self.assertNotIn("Configured SDK version:", joined)


if __name__ == "__main__":
    unittest.main()
