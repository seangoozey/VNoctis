import tempfile
import unittest

from fastapi.testclient import TestClient

import main
from bench import (
    BenchStore,
    compute_cpu_percent,
    parse_capture_stats_from_logs,
    percentile,
    runs_to_csv,
    summarize_metric,
)
from config import settings_from_env


class BenchMathTests(unittest.TestCase):
    def test_percentile_linear_interpolation(self):
        self.assertIsNone(percentile([], 0.5))
        self.assertEqual(percentile([10, 20, 30], 0.5), 20.0)
        self.assertAlmostEqual(percentile([10, 20], 0.95), 19.5)
        self.assertEqual(percentile([5], 0.9), 5.0)

    def test_summarize_excludes_warmups_and_counts_timeouts(self):
        samples = [
            {"seq": 1, "warmup": True, "ok": True, "ms": 999},
            {"seq": 2, "warmup": True, "ok": False},
            {"seq": 3, "ok": True, "ms": 10},
            {"seq": 4, "ok": True, "ms": 20},
            {"seq": 5, "ok": True, "ms": 30},
            {"seq": 6, "ok": False, "timedOut": True, "ms": None},
        ]
        s = summarize_metric(samples, timeout_cap_ms=1000)
        self.assertEqual(s["warmupCount"], 2)
        self.assertEqual(s["okCount"], 3)
        self.assertEqual(s["totalCount"], 4)
        self.assertEqual(s["timeoutCount"], 1)
        self.assertEqual(s["interruptedCount"], 0)
        self.assertEqual(s["medianOkMs"], 20.0)
        self.assertEqual(s["minMs"], 10.0)
        self.assertEqual(s["maxMs"], 30.0)
        self.assertAlmostEqual(s["p95AllCapMs"], 854.5, places=1)

    def test_summarize_all_timeouts_and_interrupted_separate(self):
        all_to = [{"seq": i, "ok": False, "ms": None} for i in range(1, 6)]
        s = summarize_metric(all_to, 1000)
        self.assertEqual(s["okCount"], 0)
        self.assertIsNone(s["medianOkMs"])
        self.assertEqual(s["p95AllCapMs"], 1000.0)
        self.assertEqual(s["timeoutCount"], 5)

        mixed = [
            {"seq": 1, "ok": True, "ms": 10},
            {"seq": 2, "interrupted": True, "ok": False},
            {"seq": 3, "interrupted": True, "ok": False},
        ]
        m = summarize_metric(mixed, 1000)
        self.assertEqual(m["interruptedCount"], 2)
        self.assertEqual(m["totalCount"], 1)
        self.assertEqual(m["okCount"], 1)
        self.assertEqual(m["timeoutCount"], 0)

    def test_timeout_cap_prevents_survivorship_bias_win(self):
        clean = [{"seq": i, "ok": True, "ms": 50} for i in range(1, 21)]
        flaky = [
            ({"seq": i, "ok": True, "ms": 5} if i <= 10 else {"seq": i, "ok": False, "ms": None})
            for i in range(1, 21)
        ]
        sc = summarize_metric(clean, 2000)
        sf = summarize_metric(flaky, 2000)
        # Naive success-only median would falsely call flaky run faster (5ms vs 50ms).
        self.assertLess(sf["medianOkMs"], sc["medianOkMs"])
        # p95AllCapMs exposes the failure-heavy run truthfully.
        self.assertGreater(sf["p95AllCapMs"], sc["p95AllCapMs"])

    def test_cpu_percent_and_log_parse(self):
        st = {
            "cpu_stats": {"cpu_usage": {"total_usage": 3_000_000_000}, "system_cpu_usage": 20_000_000_000, "online_cpus": 4},
            "precpu_stats": {"cpu_usage": {"total_usage": 1_000_000_000}, "system_cpu_usage": 10_000_000_000},
        }
        self.assertEqual(compute_cpu_percent(st), 80.0)
        bad = {
            "cpu_stats": {"cpu_usage": {"total_usage": 100}, "system_cpu_usage": 200, "online_cpus": 4},
            "precpu_stats": {"cpu_usage": {"total_usage": 200}, "system_cpu_usage": 100},
        }
        self.assertIsNone(compute_cpu_percent(bad))
        logs = "x\n... DirectX11VideoTrack window=150 capture+convert avg=6.25 ms max=12.50 ms\nDirectX11VideoTrack window=150 capture+convert avg=7.75 ms max=15.00 ms\n"
        parsed = parse_capture_stats_from_logs(logs)
        self.assertEqual(parsed["captureConvertAvgMs"], 7.0)
        self.assertEqual(parsed["captureConvertMaxMs"], 15.0)
        self.assertEqual(parse_capture_stats_from_logs("no matches"), {})


class BenchStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = BenchStore(self.tmp.name, max_runs=10)

    def tearDown(self):
        self.tmp.cleanup()

    def _payload(self):
        return {
            "caseKey": "1280x720|video|fps30|br12|scenario:menu",
            "orderIndex": 0,
            "scenarioLabel": "menu",
            "config": {"resolution": "1280x720", "renderMode": "video", "gameFps": 30, "bitrateMbps": 12},
            "status": "done",
            "probeConfig": {"wsPingTimeoutMs": 1000, "xTailTimeoutMs": 2500},
            "metricMeta": {"xTail": {"metricKind": "xToVideoCallback"}},
            "metrics": {"xTail": {"medianOkMs": 0.001}},
            "rawMetrics": {
                "xTail": [
                    {"seq": 1, "ok": True, "ms": 40.0},
                    {"seq": 2, "ok": True, "ms": 60.0},
                    {"seq": 3, "ok": False, "ms": None},
                ],
            },
            "sessionInfo": {"sessionId": "sess1"},
            "streamHealth": {"avgFps": 30},
        }

    def test_save_case_computes_metrics_and_ignores_client_summary(self):
        r = self.store.create_run({"label": "t1", "envPreset": "local", "gameId": "ac"})
        saved = self.store.save_case(r["id"], "c-1", self._payload(), health_extra={"containerCpuPctAvg": 55.5})
        self.assertEqual(saved["metrics"]["xTail"]["okCount"], 2)
        self.assertEqual(saved["metrics"]["xTail"]["timeoutCount"], 1)
        self.assertEqual(saved["metrics"]["xTail"]["medianOkMs"], 50.0)
        self.assertNotEqual(saved["metrics"]["xTail"]["medianOkMs"], 0.001)
        self.assertEqual(saved["metrics"]["xTail"]["metricKind"], "xToVideoCallback")
        self.assertEqual(saved["streamHealth"]["containerCpuPctAvg"], 55.5)
        self.assertEqual(len(saved["samples"]["xTail"]), 3)

        # Same caseId replaces rather than duplicates.
        self.store.save_case(r["id"], "c-1", self._payload())
        loaded = self.store.get_run(r["id"])
        self.assertEqual(len(loaded["cases"]), 1)
        self.assertEqual(loaded["cases"][0]["metrics"]["xTail"]["medianOkMs"], 50.0)

    def test_skipped_case_preserved_without_metrics(self):
        r = self.store.create_run({})
        saved = self.store.save_case(r["id"], "skip1", {
            "status": "skipped", "caseKey": "k", "skipReason": "canvas requires HTTPS",
        })
        self.assertEqual(saved["status"], "skipped")
        self.assertEqual(saved["skipReason"], "canvas requires HTTPS")
        self.assertEqual(saved["metrics"], {})

    def test_startup_reconciles_running_status(self):
        r = self.store.create_run({})
        self.assertEqual(r["status"], "running")
        reloaded = BenchStore(self.tmp.name, max_runs=10)
        self.assertEqual(reloaded.get_run(r["id"])["status"], "interrupted")

    def test_prune_respects_pinned(self):
        first = self.store.create_run({"label": "r0"})["id"]
        second = self.store.create_run({"label": "r1"})["id"]
        self.store.update_run(first, {"pinned": True})
        self.store.update_run(second, {"pinned": True})
        for i in range(12):
            self.store.create_run({"label": f"later-{i}"})
        self.store.prune()
        self.assertIsNotNone(self.store.get_run(first))
        self.assertIsNotNone(self.store.get_run(second))
        unpinned_left = [r for r in self.store._runs.values() if not r.get("pinned")]
        self.assertLessEqual(len(unpinned_left), 10)

    def test_import_dedupe_and_conflict(self):
        r = self.store.create_run({"label": "orig"})
        self.store.save_case(r["id"], "c1", self._payload())
        bundle = self.store.export_bundle()
        other_dir = tempfile.mkdtemp()
        s2 = BenchStore(other_dir)
        res1 = s2.import_payload(bundle)
        self.assertEqual(res1["imported"], 1)
        res2 = s2.import_payload(bundle)
        self.assertEqual(res2["imported"], 0)
        self.assertEqual(res2["skippedDuplicates"], 1)

        # Same id, different content -> gets a fresh id and importedFromId reference.
        modified = bundle["runs"][0]
        modified["notes"] = "different notes"
        res3 = s2.import_payload({"runs": [modified]})
        self.assertEqual(res3["imported"], 1)
        conflicted = [x for x in s2._runs.values() if x.get("importedFromId")]
        self.assertEqual(len(conflicted), 1)

    def test_reimport_own_export_skips_all(self):
        r1 = self.store.create_run({"label": "good"})
        self.store.save_case(r1["id"], "c1", self._payload())
        self.store.update_run(r1["id"], {"status": "done", "subjective": {"feel": "ok"}})
        r2 = self.store.create_run({"label": "partial"})
        self.store.save_case(r2["id"], "c1", {"status": "error", "caseKey": "k2", "error": "boom"})
        self.store.update_run(r2["id"], {"status": "done"})
        bundle = self.store.export_bundle()
        res1 = self.store.import_payload(bundle)
        self.assertEqual(res1["imported"], 0, res1)
        self.assertEqual(res1["skippedDuplicates"], 2)
        self.assertEqual(len(self.store._runs), 2)
        # Importing into a different store and then re-importing must also dedupe.
        s2 = BenchStore(tempfile.mkdtemp())
        self.assertEqual(s2.import_payload(bundle)["imported"], 2)
        self.assertEqual(s2.import_payload(bundle)["imported"], 0)
        self.assertEqual(len(s2._runs), 2)

    def test_csv_export_rows_and_skipped_row(self):
        r = self.store.create_run({"gameId": "ac"})
        self.store.save_case(r["id"], "c-1", self._payload())
        self.store.save_case(r["id"], "skip1", {"status": "skipped", "caseKey": "k", "skipReason": "no ctx"})
        csv_text = runs_to_csv([self.store.get_run(r["id"])])
        lines = csv_text.strip().splitlines()
        self.assertIn("value_ms", lines[0])
        self.assertEqual(len(lines), 1 + 3 + 1)  # 3 xTail samples + 1 skipped row


class BenchApiTests(unittest.TestCase):
    def setUp(self):
        settings = settings_from_env({"VNM_NATIVE_LOCAL_TOKEN": "unit-test-token-123"})
        self.tmp = tempfile.TemporaryDirectory()
        self.store = BenchStore(self.tmp.name, max_runs=50)
        self.prev = (
            getattr(main.app.state, "settings", None),
            getattr(main.app.state, "manager", None),
            getattr(main.app.state, "bench_store", None),
        )
        main.app.state.settings = settings
        main.app.state.bench_store = self.store

        class FakeMgr:
            sessions = {}

        main.app.state.manager = FakeMgr()
        self.client = TestClient(main.app)

    def tearDown(self):
        main.app.state.settings, main.app.state.manager, main.app.state.bench_store = self.prev
        self.client.close()
        self.tmp.cleanup()

    def test_auth_and_crud_export_import(self):
        self.assertEqual(self.client.get("/api/bench/runs").status_code, 401)
        self.client.post("/api/login", json={"token": "unit-test-token-123"})
        created = self.client.post("/api/bench/runs", json={"label": "api-run", "gameId": "ac"})
        self.assertEqual(created.status_code, 200)
        run = created.json()
        self.assertTrue(run["runToken"])

        put = self.client.put(f"/api/bench/runs/{run['id']}/cases/c-0001", json={
            "caseKey": "k1", "orderIndex": 0, "status": "done",
            "probeConfig": {"xTailTimeoutMs": 2500},
            "rawMetrics": {"xTail": [{"seq": 1, "ok": True, "ms": 70}, {"seq": 2, "ok": False}]},
        })
        self.assertEqual(put.status_code, 200)
        self.assertEqual(put.json()["case"]["metrics"]["xTail"]["okCount"], 1)

        got = self.client.get(f"/api/bench/runs/{run['id']}")
        self.assertEqual(got.status_code, 200)
        self.assertEqual(len(got.json()["cases"]), 1)

        # Static export routes must not be swallowed by {run_id} path param.
        exp_all = self.client.get("/api/bench/export/all")
        self.assertEqual(exp_all.status_code, 200)
        self.assertIn("runs", exp_all.json())
        csv_all = self.client.get("/api/bench/export.csv")
        self.assertEqual(csv_all.status_code, 200)
        self.assertIn("text/csv", csv_all.headers["content-type"])

        single_csv = self.client.get(f"/api/bench/runs/{run['id']}/export.csv")
        self.assertEqual(single_csv.status_code, 200)
        single_json = self.client.get(f"/api/bench/runs/{run['id']}/export")
        self.assertEqual(single_json.status_code, 200)

        imp = self.client.post("/api/bench/runs/import", json=exp_all.json())
        self.assertEqual(imp.status_code, 200)
        self.assertEqual(imp.json()["skippedDuplicates"], 1)

        upd = self.client.put(f"/api/bench/runs/{run['id']}", json={"pinned": True, "subjective": {"feel": "ok", "note": "fine"}})
        self.assertTrue(upd.json()["pinned"])
        self.assertEqual(upd.json()["subjective"]["feel"], "ok")

        lst = self.client.get("/api/bench/runs")
        self.assertEqual(len(lst.json()["items"]), 1)
        self.assertEqual(lst.json()["items"][0]["caseSummaries"][0]["xTailOk"], 1)

        dele = self.client.delete(f"/api/bench/runs/{run['id']}")
        self.assertEqual(dele.status_code, 200)
        self.assertEqual(self.client.get(f"/api/bench/runs/{run['id']}").status_code, 404)


if __name__ == "__main__":
    unittest.main()
