from __future__ import annotations

import asyncio
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
import sys
sys.path.insert(0, str(ROOT / "src"))

from lanes import (  # noqa: E402
    auto_py3_host_from_keyword_scan,
    resolve_lane_and_host,
    validate_py3_host_release,
)
from keyword_speaker import scan_keyword_speaker_usage  # noqa: E402


class ResolveLaneAndHostTests(unittest.TestCase):
    def test_py2_lane_pins_763_and_rejects_other_override(self):
        info = resolve_lane_and_host(None, "7.5.1.22000001", lane_routing_enabled=True, plugin_enabled=True)
        self.assertEqual(info, {"lane": "py2-pyapp", "hostRelease": "7.6.3", "source": "lane-pin"})
        with self.assertRaises(ValueError):
            resolve_lane_and_host("py2-pyapp", "7.5.1", host_override="8.5.2", plugin_enabled=True)
        with self.assertRaises(ValueError):
            resolve_lane_and_host("py2-pyapp", "7.5.1", resolved_host="8.6.2", plugin_enabled=True)

    def test_py3_precedence_override_then_job_resolved_then_auto_then_default(self):
        ov = resolve_lane_and_host(
            None, "8.3.3", host_override="8.5.2", auto_host_release="8.5.2",
            resolved_host="8.6.2", lane_routing_enabled=True, plugin_enabled=True,
        )
        self.assertEqual(ov, {"lane": "py3-modern", "hostRelease": "8.5.2", "source": "override"})

        job = resolve_lane_and_host(
            None, "8.3.3", resolved_host="8.5.2", auto_host_release="8.6.2",
            lane_routing_enabled=True, plugin_enabled=True,
        )
        self.assertEqual(job["hostRelease"], "8.5.2")
        self.assertEqual(job["source"], "job-resolved")

        auto = resolve_lane_and_host(
            None, "8.3.3", auto_host_release="8.5.2", lane_routing_enabled=True, plugin_enabled=True,
        )
        self.assertEqual(auto["hostRelease"], "8.5.2")
        self.assertEqual(auto["source"], "preflight-auto")

        default = resolve_lane_and_host(None, "8.3.3", lane_routing_enabled=True, plugin_enabled=True)
        self.assertEqual(default["hostRelease"], "8.6.2")
        self.assertEqual(default["source"], "lane-default")

    def test_override_validation_and_configured_default_resolved_host(self):
        with self.assertRaises(ValueError):
            validate_py3_host_release("8.7.1")
        with self.assertRaises(ValueError):
            validate_py3_host_release("8.5.2.26010301")
        # Explicit override is limited to supported selectable hosts even when env default differs.
        with self.assertRaises(ValueError):
            resolve_lane_and_host("py3-modern", "8.3.3", host_override="8.7.1",
                                  environ={"PY3_MODERN_HOST_SDK": "8.7.1"})
        # Job-resolved host equal to configured default env pin is allowed.
        job = resolve_lane_and_host("py3-modern", "8.7.1.1", resolved_host="8.7.1",
                                    environ={"PY3_MODERN_HOST_SDK": "8.7.1"})
        self.assertEqual(job["hostRelease"], "8.7.1")

    def test_auto_py3_host_from_keyword_scan_rules(self):
        h, code, reason = auto_py3_host_from_keyword_scan(
            default_host="8.6.2", keyword_speaker_count=20, game_version="8.3.3.24111502",
        )
        self.assertEqual((h, code), ("8.5.2", "preflight-auto"))
        self.assertIn("keyword", reason.lower())
        # Game engine newer than 8.5.2 must not be routed to 8.5.2 host by Auto.
        h2, code2, _ = auto_py3_host_from_keyword_scan(
            default_host="8.6.2", keyword_speaker_count=5, game_version="8.6.2.1",
        )
        self.assertEqual((h2, code2), ("8.6.2", "lane-default"))
        # No keyword speakers -> keep default host.
        h3, code3, _ = auto_py3_host_from_keyword_scan(
            default_host="8.6.2", keyword_speaker_count=0, game_version="8.3.3",
        )
        self.assertEqual((h3, code3), ("8.6.2", "lane-default"))


class KeywordSpeakerScanTests(unittest.TestCase):
    def test_detects_keyword_speaker_only_when_defined_and_say_string(self):
        texts = {
            "game/a.rpy": (
                'define class = Character("Class")\n'
                'label start:\n'
                '    class "*Breathe in*"\n'
                '    class "Second line"\n'
                '    s """example:\nclass "inside multiline string"\n"""\n'
                '    return "ok"\n'
                '    # class "in comment"\n'
            ),
            "game/b.rpy": 'undefinedkw = 1\ndef "not defined keyword as var"\n',
        }
        res = scan_keyword_speaker_usage(texts)
        self.assertEqual(res["keywordSpeakerCount"], 2)
        self.assertEqual(res["names"], ["class"])
        self.assertTrue(all("game/a.rpy" in e for e in res["examples"]))

    def test_ignores_non_keyword_or_undefined_names(self):
        texts = {"game/a.rpy": 'define import = 1\nother "hi"\n'}
        # `import` not defined by define? It IS define import = 1 -> defined, and next line is `other "hi"` (not `import "hi"`)
        self.assertEqual(scan_keyword_speaker_usage(texts)["keywordSpeakerCount"], 0)
        texts2 = {"game/a.rpy": 'label start:\n    class "hi"\n'}  # not defined -> not flagged
        self.assertEqual(scan_keyword_speaker_usage(texts2)["keywordSpeakerCount"], 0)


class HostFallbackWrapperTests(unittest.TestCase):
    """Exercise RenPyBuilder.build_game wrapper without running real subprocess builds."""

    def _make_builder_instance(self):
        from builder import RenPyBuilder
        inst = RenPyBuilder.__new__(RenPyBuilder)
        inst.logs_dir = Path(tempfile.mkdtemp(prefix="vnm-hfb-"))
        inst.web_builds_path = Path(tempfile.mkdtemp(prefix="vnm-hfb-wb-"))
        inst.notifications = []
        async def fake_notify(job_id, status, **kwargs):
            inst.notifications.append((status, kwargs))
        inst._notify_api_status = fake_notify
        return inst

    def test_auto_fallback_retries_once_on_85_and_reports_success(self):
        inst = self._make_builder_instance()
        calls = []

        async def fake_once(**kwargs):
            calls.append(kwargs["host_sdk_version"])
            if len(calls) == 1:
                err = RuntimeError("web_build command failed with exit code 1")
                err.vnm_failure_stage = "packaging"
                err.vnm_failed_extra = {"exitCode": 1}
                raise err
            return {"webBuildPath": "/web-builds/test", "hostSdkVersion": "8.5.2.26010301"}

        inst._build_game_once = fake_once
        inst._can_auto_fallback_py3_host = lambda *a, **kw: True

        logs = []
        async def log_cb(line):
            logs.append(line)

        res = asyncio.run(inst.build_game(
            "job1", "g1", "/games/test", log_cb, host_sdk_version="8.6.2", allow_host_fallback=True,
        ))
        self.assertEqual(calls, ["8.6.2", "8.5.2"])
        self.assertEqual(res["hostSdkVersion"], "8.5.2.26010301")
        self.assertEqual(inst.notifications, [], "attempt-1 failure notification must be suppressed on retry")
        self.assertTrue(any("Auto host fallback" in l for l in logs))

    def test_no_retry_when_not_eligible_sends_failure_notification_once(self):
        inst = self._make_builder_instance()
        calls = []

        async def fake_once(**kwargs):
            calls.append(kwargs["host_sdk_version"])
            err = RuntimeError("web_build command failed with exit code 1")
            err.vnm_failure_stage = "packaging"
            err.vnm_failed_extra = {"exitCode": 1}
            raise err

        inst._build_game_once = fake_once
        inst._can_auto_fallback_py3_host = lambda *a, **kw: False

        async def log_cb(line):
            pass

        with self.assertRaises(RuntimeError):
            asyncio.run(inst.build_game(
                "job2", "g1", "/games/test", log_cb, host_sdk_version="8.6.2", allow_host_fallback=False,
            ))
        self.assertEqual(calls, ["8.6.2"])
        self.assertEqual(len(inst.notifications), 1)
        self.assertEqual(inst.notifications[0][0], "failed")
        self.assertEqual(inst.notifications[0][1]["stage"], "packaging")


if __name__ == "__main__":
    unittest.main()
