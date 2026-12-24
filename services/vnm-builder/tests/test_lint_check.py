import asyncio
from pathlib import Path
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from lint_check import parse_lint_report, run_target_sdk_lint


SAMPLE_REPORT = (
    "\ufeff... lint report, generated at: Thu Dec 24 12:00:00 2026\n"
    "\n"
    "game/script.rpy:12 The label start has been defined more than once.\n"
    "\n"
    "game/other.rpy:3 Script uses non-ASCII filename.\n"
    "    Note: extra detail line for second issue.\n"
    "\n"
    "Statistics:\n"
    "\n"
    "   1,234 script statements.\n"
    "   5 labels.\n"
    "\n"
    "Remember to set config.developer to False before releasing.\n"
    "Lint is not a substitute for testing your game.\n"
)


class ParseLintReportTests(unittest.TestCase):
    def test_parses_issue_blocks_and_excludes_statistics_and_boilerplate(self):
        parsed = parse_lint_report(SAMPLE_REPORT)
        self.assertEqual(parsed["issueCount"], 2)
        self.assertIn("game/script.rpy:12", parsed["issues"][0])
        self.assertIn("extra detail line", parsed["issues"][1])
        self.assertNotIn("1,234", "\n".join(parsed["issues"]))
        self.assertIn("1,234 script statements.", parsed["statistics"])
        self.assertNotIn("Remember to", parsed["statistics"])
        self.assertIn("lint report", parsed["reportHeader"])


def write_fake_renpy_sh(sdk_dir: Path, body: str) -> Path:
    sdk_dir.mkdir(parents=True, exist_ok=True)
    script = sdk_dir / "renpy.sh"
    script.write_text("#!/bin/sh\nset -eu\n" + body + "\n", encoding="utf-8")
    script.chmod(0o755)
    return script


class RunTargetSdkLintTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.game = base / "Game"
        (self.game / "game").mkdir(parents=True)
        (self.game / "game" / "script.rpy").write_text("label start:\n    return\n")
        self.sdk = base / "sdk"

    async def asyncTearDown(self):
        self.tmp.cleanup()

    def make_builder(self, sdk_path: Path, version="7.4.11"):
        return SimpleNamespace(
            active_lints={},
            sdk_path=sdk_path,
            sdk_version=version,
            sdk_manager=SimpleNamespace(cached=lambda release: sdk_path),
            game_sdk_status=lambda p, o=None: {"targetRelease": "7.4.11", "gameVersion": None},
            web_builds_path=Path(self.tmp.name) / "web-builds",
        )

    def find_report_arg(self):
        return (
            'report=""\nprev=""\n'
            'for arg in "$@"; do if [ "$prev" = "lint" ]; then report="$arg"; fi; prev="$arg"; done\n'
        )

    async def test_completed_lint_parses_report_and_cleans_overlay(self):
        script_body = self.find_report_arg() + (
            "printf '\\357\\273\\277... lint report, generated at: now\\n\\n"
            "game/a.rpy:1 issue one\\n\\ngame/b.rpy:2 issue two\\n\\nStatistics:\\n\\n   10 lines\\n' > \"$report\"\n"
            "exit 0"
        )
        write_fake_renpy_sh(self.sdk, script_body)
        builder = self.make_builder(self.sdk)
        result = await run_target_sdk_lint(builder, "job-ok", str(self.game), "7.4.11", timeout_seconds=20)
        self.assertEqual(result["status"], "completed", result)
        self.assertEqual(result["issueCount"], 2)
        self.assertEqual(result["targetRelease"], "7.4.11")
        self.assertEqual(result["sdkVersion"], "7.4.11")
        self.assertEqual(builder.active_lints, {})

    async def test_nonzero_exit_returns_error_with_log_tail(self):
        write_fake_renpy_sh(self.sdk, 'echo "SyntaxError on line 4" >&2\nexit 3\n')
        builder = self.make_builder(self.sdk)
        result = await run_target_sdk_lint(builder, "job-err", str(self.game), "7.4.11", timeout_seconds=20)
        self.assertEqual(result["status"], "error")
        self.assertEqual(result["exitCode"], 3)
        self.assertIn("SyntaxError on line 4", result["logTail"])
        self.assertEqual(builder.active_lints, {})

    async def test_cached_non_default_target_is_selected_and_missing_raises(self):
        from sdk_manager import SDKNotCachedError

        write_fake_renpy_sh(self.sdk, self.find_report_arg() + 'printf "\\ufeff... lint report, generated at: now\\n" > "$report"\nexit 0\n')
        builder = self.make_builder(self.sdk)
        builder.sdk_version = "8.5.2.26010301"
        builder.sdk_path = self.sdk / "other-sdk"
        result = await run_target_sdk_lint(builder, "job-nondefault", str(self.game), "7.4.11", timeout_seconds=20)
        self.assertEqual(result["status"], "completed", result)
        self.assertEqual(result["sdkVersion"], "7.4.11")

        builder.sdk_manager.cached = lambda release: None
        with self.assertRaises(SDKNotCachedError):
            await run_target_sdk_lint(builder, "job-missing", str(self.game), "7.4.11", timeout_seconds=20)

    async def test_timeout_kills_process_group(self):
        write_fake_renpy_sh(self.sdk, "sleep 60 &\nwait\n")
        builder = self.make_builder(self.sdk)
        started = time.monotonic()
        result = await run_target_sdk_lint(builder, "job-slow", str(self.game), "7.4.11", timeout_seconds=1)
        elapsed = time.monotonic() - started
        self.assertEqual(result["status"], "timeout")
        self.assertLess(elapsed, 10)
        self.assertEqual(builder.active_lints, {})


if __name__ == "__main__":
    unittest.main()
