from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from sdk_policy import POLICY_VERSION, resolve_sdk_target


class SDKPolicyTests(unittest.TestCase):
    def test_pinned_series_and_unmapped_exact_fallback(self):
        pinned = resolve_sdk_target("7.4.4", "8.5.2.26010301")
        self.assertEqual(pinned["targetRelease"], "7.4.11")
        self.assertEqual(pinned["policy"], "series-pinned")
        self.assertEqual(pinned["series"], "7.4")
        self.assertEqual(pinned["gameVersion"], "7.4.4")
        self.assertEqual(pinned["policyVersion"], POLICY_VERSION)

        fallback = resolve_sdk_target("8.6.2.26112614", "8.5.2.26010301")
        self.assertEqual(fallback["targetRelease"], "8.6.2")
        self.assertEqual(fallback["policy"], "exact-fallback")

    def test_game_override_and_configured_fallback(self):
        override = resolve_sdk_target("7.4.4", "8.5.2.26010301", "7.4.4")
        self.assertEqual(override["targetRelease"], "7.4.4")
        self.assertEqual(override["policy"], "game-override")

        unversioned = resolve_sdk_target(None, "8.5.2.26010301")
        self.assertEqual(unversioned["targetRelease"], "8.5.2")
        self.assertEqual(unversioned["policy"], "configured")

        for invalid in ("latest", "7.4", "7.4.4.123", "../7.4.4"):
            with self.assertRaises(ValueError):
                resolve_sdk_target("7.4.4", "8.5.2.26010301", invalid)


if __name__ == "__main__":
    unittest.main()
