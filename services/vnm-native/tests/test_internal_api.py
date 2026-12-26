import asyncio
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import main
from config import settings_from_env
from bench import BenchStore
from sessions import SessionManager, rewrite_sdp_dual_candidates, rewrite_sdp_for_loopback, valid_ipv4_literal
from test_sessions import base_settings, FakeDocker


VALID_UID = "11111111-2222-4333-8444-555555555555"
GAME_ID = "a" * 32


class DualCandidateSdpTests(unittest.TestCase):
    SAMPLE = (
        "v=0\r\n"
        "o=- 1 1 IN IP4 172.20.26.3\r\n"
        "m=video 9 UDP/TLS/RTP/SAVPF 96\r\n"
        "c=IN IP4 172.20.26.3\r\n"
        "a=candidate:cont1 1 udp 2113937151 172.20.26.3 10000 typ host\r\n"
        "a=candidate:mdns1 1 udp 2113937151 abc123.local 10000 typ host\r\n"
        "a=candidate:srflx1 1 udp 1694498815 8.8.8.8 5555 typ srflx\r\n"
        "a=end-of-candidates\r\n"
        "a=mid:0\r\n"
        "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"
        "c=IN IP4 172.20.26.3\r\n"
        "a=candidate:cont2 1 udp 2113937151 172.20.26.3 10000 typ host\r\n"
        "a=end-of-candidates\r\n"
        "a=mid:1\r\n"
    )

    def test_emits_lan_and_wan_without_container_ips_or_domains(self):
        out = rewrite_sdp_dual_candidates(self.SAMPLE, 40001, lan_ip="192.168.50.3", wan_ip="203.0.113.10")
        self.assertIn(" 192.168.50.3 40001 typ host", out)
        self.assertIn(" 203.0.113.10 40001 typ host", out)
        cand_lines = [l for l in out.splitlines() if l.startswith("a=candidate:")]
        self.assertFalse(any("172.20.26.3" in l for l in cand_lines))
        self.assertFalse(any(".local" in l for l in cand_lines))
        self.assertFalse(any("typ srflx" in l for l in cand_lines))
        self.assertIn("m=video 9 UDP/TLS/RTP/SAVPF 96", out)

        # Every m= section must carry the candidates BEFORE its own end-of-candidates,
        # and nothing may be appended after the final end-of-candidates.
        self.assertEqual(out.count("a=candidate:vnm-lan"), 2)
        self.assertEqual(out.count("a=candidate:vnm-wan"), 2)
        self.assertTrue(out.rstrip().endswith("a=mid:1"))
        for section in out.split("m=")[1:]:
            s_lines = section.splitlines()
            eoc_idx = s_lines.index("a=end-of-candidates")
            cand_idxs = [i for i, l in enumerate(s_lines) if l.startswith("a=candidate:")]
            self.assertTrue(cand_idxs, f"section missing candidates: {section}")
            self.assertTrue(all(i < eoc_idx for i in cand_idxs), f"candidate after end-of-candidates: {section}")
            self.assertEqual(len(cand_idxs), 2)
            lan_line = next(l for l in s_lines if "vnm-lan" in l)
            wan_line = next(l for l in s_lines if "vnm-wan" in l)
            self.assertGreater(int(lan_line.split()[3]), int(wan_line.split()[3]))

    def test_wan_only_and_invalid_inputs(self):
        out = rewrite_sdp_dual_candidates(self.SAMPLE, 40005, lan_ip=None, wan_ip="203.0.113.20")
        self.assertIn(" 203.0.113.20 40005 typ host", out)
        self.assertNotIn("vnm-lan", out)
        self.assertEqual(rewrite_sdp_dual_candidates(self.SAMPLE, 40005, lan_ip=None, wan_ip=None), "")
        self.assertEqual(rewrite_sdp_dual_candidates(self.SAMPLE, 40005, lan_ip="example.com", wan_ip="not-ip"), "")

    def test_legacy_rewrite_unchanged(self):
        out = rewrite_sdp_for_loopback(self.SAMPLE, 55555, advertise_ip="127.0.0.1")
        self.assertIn(" 127.0.0.1 55555 typ host", out)

    def test_fallback_rewrite_never_writes_fqdn_into_candidates(self):
        for bad_ip in ("vnoctis.example.com", "", None, "999.999.999.999", "0.0.0.0", "224.0.0.1"):
            out = rewrite_sdp_for_loopback(self.SAMPLE, 40009, advertise_ip=bad_ip or "")
            self.assertNotIn("typ host", out)
            self.assertFalse(any("example.com" in l for l in out.splitlines() if l.startswith("a=candidate:")))
        self.assertIsNone(valid_ipv4_literal("vnoctis.example.com"))
        self.assertIsNone(valid_ipv4_literal("127.0.0.1"))
        self.assertEqual(valid_ipv4_literal("127.0.0.1", allow_loopback=True), "127.0.0.1")

    def test_public_ip_discovery_failure_and_non_global_rejected(self):
        from types import SimpleNamespace
        import httpx
        prev_settings = getattr(main.app.state, "settings", None)
        prev_cache = getattr(main.app.state, "public_ip_cache", None)
        main.app.state.settings = {"advertise_ip": "", "public_ip_url": "https://example.invalid/trace"}
        try:
            async def run():
                with patch("httpx.AsyncClient.get", side_effect=httpx.ConnectError("offline")):
                    main.app.state.public_ip_cache = None
                    self.assertIsNone(await main._get_public_ip())
                # Cached failure is reused for 60s (no per-request lookup storm).
                self.assertIsNotNone(main.app.state.public_ip_cache)

                for private_text in ("ip=192.168.50.5\n", "ip=127.0.0.1\n", "ip=10.0.0.2\n", "not-an-ip\n"):
                    with patch("httpx.AsyncClient.get", return_value=SimpleNamespace(status_code=200, text=private_text)):
                        main.app.state.public_ip_cache = None
                        self.assertIsNone(await main._get_public_ip())

                with patch("httpx.AsyncClient.get", return_value=SimpleNamespace(status_code=200, text="ip=8.8.4.4\n")):
                    main.app.state.public_ip_cache = None
                    self.assertEqual(await main._get_public_ip(), "8.8.4.4")
            asyncio.run(run())
        finally:
            main.app.state.settings = prev_settings
            main.app.state.public_ip_cache = prev_cache


class SessionInternalBindingTests(unittest.IsolatedAsyncioTestCase):
    async def test_internal_user_binding_caps_and_pids_limit(self):
        mgr = SessionManager(base_settings(VNM_NATIVE_USER_MAX_SESSIONS="2"), docker_client=FakeDocker())
        entry = {"id": GAME_ID, "title": "Game", "launchScript": "Game.sh", "gameDir": "/game", "volume": "/host/games/MyGame"}

        async def noop_monitor(self, sid):
            return None

        with patch("sessions.Path") as mock_path, patch("os.makedirs"), patch("os.chown"), patch.object(
            SessionManager, "_monitor_session", new=noop_monitor
        ):
            mock_path.return_value.__truediv__.return_value = mock_path.return_value
            s1 = await mgr.create_session(GAME_ID, "1920x1080", "webrtc", 12, game_fps=30, skip_splash=True,
                                          external_user_id=VALID_UID, entry_override=entry)
            self.assertEqual(s1["userId"], VALID_UID)
            kw = mgr._docker().containers.last_kwargs
            self.assertEqual(kw["pids_limit"], 512)
            self.assertEqual(kw["cap_drop"], ["ALL"])
            self.assertEqual(kw["memswap_limit"], kw["mem_limit"])
            self.assertIs(kw["init"], True)
            self.assertIn("no-new-privileges:true", kw["security_opt"])
            self.assertEqual(kw["labels"]["vnm.native.user"], VALID_UID)
            self.assertEqual(kw["labels"]["vnm.native.vnmGame"], GAME_ID)
            self.assertEqual(kw["volumes"]["/host/games/MyGame"], {"bind": "/game", "mode": "ro"})
            self.assertEqual(kw["environment"]["RENPY_SKIP_SPLASHSCREEN"], "1")

            # Same (userId, gameId) second launch rejected with existingSessionId on error.
            with self.assertRaises(Exception) as ctx:
                await mgr.create_session(GAME_ID, "1280x720", "webrtc", 12, external_user_id=VALID_UID, entry_override=entry)
            self.assertEqual(ctx.exception.status_code, 409)
            self.assertEqual(getattr(ctx.exception, "existing_session_id"), s1["id"])

            # Bad userId rejected.
            with self.assertRaises(Exception) as ctx2:
                await mgr.create_session("b" * 32, "1280x720", "webrtc", 12, external_user_id="../evil", entry_override=entry)
            self.assertEqual(ctx2.exception.status_code, 400)

            # Per-user cap has structured code
            mgr2 = SessionManager(base_settings(VNM_NATIVE_USER_MAX_SESSIONS="1"), docker_client=FakeDocker())
            with patch("sessions.Path"), patch("os.makedirs"), patch("os.chown"), patch.object(SessionManager, "_monitor_session", new=noop_monitor):
                entry2 = dict(entry, id="c" * 32)
                await mgr2.create_session("c" * 32, "1280x720", "webrtc", 12, external_user_id=VALID_UID, entry_override=entry2)
                with self.assertRaises(Exception) as cap_ctx:
                    await mgr2.create_session("d" * 32, "1280x720", "webrtc", 12, external_user_id=VALID_UID, entry_override=dict(entry, id="d" * 32))
                self.assertEqual(cap_ctx.exception.status_code, 409)
                self.assertEqual(getattr(cap_ctx.exception, "code", None), "USER_SESSION_LIMIT")

            # Patch bundle mount maps host staging subdir to read-only /patches
            mgr3 = SessionManager(base_settings(VNM_NATIVE_STAGING_HOST_PATH="/host/stage"), docker_client=FakeDocker())
            with patch("sessions.Path"), patch("os.makedirs"), patch("os.chown"), patch.object(SessionManager, "_monitor_session", new=noop_monitor):
                pe = dict(entry, patchBundleId="e" * 32, patchCount=3)
                s_patch = await mgr3.create_session(GAME_ID, "1280x720", "webrtc", 12, external_user_id=VALID_UID, entry_override=pe)
                kw3 = mgr3._docker().containers.last_kwargs
                self.assertEqual(kw3["volumes"]["/host/stage/" + "e" * 32], {"bind": "/patches", "mode": "ro"})
                self.assertEqual(kw3["environment"]["PATCH_BUNDLE_DIR"], "/patches")
                self.assertEqual(s_patch["patchCount"], 3)


class InternalApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        lib_root = Path(self.tmp.name) / "lib"
        host_root = Path(self.tmp.name) / "host"
        game_lib = lib_root / "My Game"
        game_host = host_root / "My Game"
        game_lib.mkdir(parents=True)
        game_host.mkdir(parents=True)
        (game_lib / "My Game.sh").write_text("#!/bin/sh\n", encoding="utf-8")
        (game_lib / "lib").mkdir()

        settings = settings_from_env({
            "VNM_NATIVE_LOCAL_TOKEN": "standalone-token-123",
            "NATIVE_INTERNAL_TOKEN": "internal-secret-token-0123456789abcdef",
            "VNM_NATIVE_STANDALONE_UI": "0",
            "VNM_NATIVE_LIBRARY_HOST_PATH": str(host_root),
        })
        settings["library_dir"] = str(lib_root)
        settings["library_host_path"] = str(host_root)
        self.prev = (
            getattr(main.app.state, "settings", None),
            getattr(main.app.state, "manager", None),
        )
        self.created_calls = []
        self.stopped_ids = []

        outer = self

        class FakeMgr:
            sessions = {"running-1": {"id": "running-1", "status": "running", "mode": "webrtc", "ip": "172.16.0.5", "signalToken": "sig"}}
            runtime_image_state = {"status": "ready"}

            def __init__(self):
                self.settings = settings

            async def list_sessions(self):
                return [{"id": "running-1", "status": "running", "userId": VALID_UID}]

            async def get_session(self, sid):
                return {"id": sid, "status": "running"} if sid == "running-1" else None

            async def create_session(self, game_id, resolution, mode, bitrate_mbps, **kwargs):
                outer.created_calls.append((game_id, resolution, mode, bitrate_mbps, kwargs))
                return {"id": "s-new-1", "gameId": game_id, "userId": kwargs.get("external_user_id"), "status": "starting"}

            async def stop_session(self, sid, reason="user"):
                outer.stopped_ids.append(sid)
                return sid == "running-1"

        main.app.state.settings = settings
        main.app.state.manager = FakeMgr()
        self.prev_bench_store = getattr(main.app.state, "bench_store", None)
        main.app.state.bench_store = BenchStore(Path(self.tmp.name) / "bench-store")
        self.client = TestClient(main.app)

    def tearDown(self):
        main.app.state.bench_store = self.prev_bench_store
        main.app.state.settings, main.app.state.manager = self.prev
        self.client.close()
        self.tmp.cleanup()

    def test_internal_token_required_and_legacy_blocked(self):
        self.assertEqual(self.client.get("/internal/sessions").status_code, 401)
        self.assertEqual(self.client.get("/internal/health").headers.get("x", "ok"), "ok")
        self.assertEqual(self.client.get("/internal/health", headers={"X-VNM-Native-Token": "wrong"}).status_code, 401)
        ok = self.client.get("/internal/health", headers={"X-VNM-Native-Token": "internal-secret-token-0123456789abcdef"})
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(ok.json()["userMaxSessions"], 2)

        # Legacy standalone surfaces disabled (not just 401 — 404 on HTTP, 4404 on WS).
        self.assertEqual(self.client.get("/").status_code, 404)
        self.assertEqual(self.client.get("/bench.js").status_code, 404)
        self.assertEqual(self.client.get("/api/health").status_code, 404)
        self.assertEqual(self.client.get("/api/sessions").status_code, 404)
        self.assertEqual(self.client.post("/api/login", json={"token": "vnm-native-local-dev"}).status_code, 404)
        self.assertEqual(self.client.post("/api/login", json={"token": "standalone-token-123"}).status_code, 404)
        self.assertEqual(self.client.get("/audio-worklet.js").status_code, 404)
        self.assertEqual(self.client.get("/s/whatever/").status_code, 401)
        self.assertEqual(self.client.get("/api/sessions/x/audio.pcm").status_code, 404)
        self.assertEqual(self.client.get("/healthz").status_code, 200)
        self.assertEqual(self.client.get("/healthz").json(), {"ok": True})
        with self.assertRaises(WebSocketDisconnect):
            with self.client.websocket_connect("/api/sessions/running-1/webrtc"):
                pass

    def test_create_session_validation_and_user_binding(self):
        hdr = {"X-VNM-Native-Token": "internal-secret-token-0123456789abcdef"}
        body = {
            "gameId": GAME_ID, "userId": VALID_UID, "title": "My Game",
            "librarySubdir": "My Game", "launchScript": "My Game.sh",
            "resolution": "1920x1080", "gameFps": 30, "bitrateMbps": 12, "skipSplash": True,
        }
        res = self.client.post("/internal/sessions", json=body, headers=hdr)
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["userId"], VALID_UID)
        game_id, res, mode, br, kwargs = self.created_calls[-1]
        self.assertEqual(kwargs["external_user_id"], VALID_UID)
        self.assertEqual(kwargs["entry_override"]["launchScript"], "My Game.sh")
        self.assertTrue(kwargs["entry_override"]["volume"].endswith("My Game"))

        # Host path does not exist inside the supervisor container on a Linux server:
        # validation must use the container library mount while passing host_dir to Docker.
        prev_host = main.app.state.settings["library_host_path"]
        try:
            main.app.state.settings["library_host_path"] = "/host-only/root-not-in-container"
            r_host = self.client.post("/internal/sessions", json=body, headers=hdr)
            self.assertEqual(r_host.status_code, 200, r_host.text)
            _, _, _, _, kwargs_host = self.created_calls[-1]
            self.assertEqual(kwargs_host["entry_override"]["volume"], "/host-only/root-not-in-container/My Game")

        finally:
            main.app.state.settings["library_host_path"] = prev_host

        # patchBundleId strict 32-hex validation
        r_bad_bundle = self.client.post("/internal/sessions", json={**body, "patchBundleId": "../evil"}, headers=hdr)
        self.assertEqual(r_bad_bundle.status_code, 422)
        r_bundle = self.client.post("/internal/sessions", json={**body, "patchBundleId": "c" * 32, "patchCount": 2}, headers=hdr)
        self.assertEqual(r_bundle.status_code, 200, r_bundle.text)

        # Traversal & non-basename scripts rejected.
        for bad_sub in ("../outside", "a/../b", "/abs/path", "a\\b"):
            r = self.client.post("/internal/sessions", json={**body, "librarySubdir": bad_sub}, headers=hdr)
            self.assertEqual(r.status_code, 400, (bad_sub, r.text))
        for bad_script in ("../evil.sh", "sub/evil.sh", "evil.txt", ".hidden.sh", "evil.py"):
            r = self.client.post("/internal/sessions", json={**body, "launchScript": bad_script}, headers=hdr)
            self.assertEqual(r.status_code, 400, (bad_script, r.text))
        # Missing script on disk rejected.
        r = self.client.post("/internal/sessions", json={**body, "launchScript": "Missing.sh"}, headers=hdr)
        self.assertEqual(r.status_code, 400)
        # Extra fields forbidden; malformed UUID/gameId rejected by schema.
        self.assertEqual(self.client.post("/internal/sessions", json={**body, "volume": "/etc"}, headers=hdr).status_code, 422)
        self.assertEqual(self.client.post("/internal/sessions", json={**body, "userId": "admin"}, headers=hdr).status_code, 422)
        self.assertEqual(self.client.post("/internal/sessions", json={**body, "gameId": "../x"}, headers=hdr).status_code, 422)

        # Strict field bounds and format checks (422 on out-of-range or malformed values).
        bad_overrides = [
            {"resolution": "3840x2160"}, {"resolution": "1x1"}, {"resolution": "1920x1080\n"},
            {"gameFps": 14}, {"gameFps": 61}, {"gameFps": -100}, {"gameFps": 10**9},
            {"bitrateMbps": 0.5}, {"bitrateMbps": 41}, {"bitrateMbps": -5},
            {"patchCount": -1}, {"patchCount": 501},
            {"title": ""}, {"title": "x" * 201},
            {"userId": VALID_UID + " "}, {"userId": "../" + VALID_UID},
            {"launchScript": "evil.sh\r\n"}, {"librarySubdir": "My Game\x00"},
        ]
        for extra in bad_overrides:
            res_bad = self.client.post("/internal/sessions", json={**body, **extra}, headers=hdr)
            self.assertIn(res_bad.status_code, (400, 422), (extra, res_bad.status_code))
        for ok_extra in ({"gameFps": 15, "bitrateMbps": 1}, {"gameFps": 60, "bitrateMbps": 40}, {"resolution": "1280x720"}):
            res_ok = self.client.post("/internal/sessions", json={**body, **ok_extra}, headers=hdr)
            self.assertEqual(res_ok.status_code, 200, (ok_extra, res_ok.text))

    def test_stop_session_and_ws_auth_order(self):
        hdr = {"X-VNM-Native-Token": "internal-secret-token-0123456789abcdef"}
        self.assertEqual(self.client.post("/internal/sessions/running-1/stop", headers=hdr).status_code, 200)
        self.assertEqual(self.client.post("/internal/sessions/unknown/stop", headers=hdr).status_code, 404)

        # Invalid token rejected with 4401 even when session id is nonexistent.
        with self.assertRaises(WebSocketDisconnect) as ctx1:
            with self.client.websocket_connect("/internal/sessions/does-not-exist/signal", headers={"X-VNM-Native-Token": "bad"}):
                pass
        self.assertEqual(ctx1.exception.code, 4401)
        with self.assertRaises(WebSocketDisconnect) as ctx2:
            with self.client.websocket_connect("/internal/sessions/does-not-exist/signal"):
                pass
        self.assertEqual(ctx2.exception.code, 4401)

    def test_internal_bench_requires_token_and_persists_cases(self):
        good = {"X-VNM-Native-Token": "internal-secret-token-0123456789abcdef"}
        self.assertEqual(self.client.get("/internal/bench/runs").status_code, 401)
        self.assertEqual(self.client.get("/internal/bench/export.csv").status_code, 401)
        run = self.client.post("/internal/bench/runs", json={"label": "m2-bench", "gameId": GAME_ID}, headers=good)
        self.assertEqual(run.status_code, 200)
        rid = run.json()["id"]
        case = self.client.put(
            f"/internal/bench/runs/{rid}/cases/c-1",
            json={
                "config": {"resolution": "1280x720", "renderMode": "canvas"},
                "rawMetrics": {"wsPing": [{"ms": 1.2, "ok": True}, {"ms": 1.4, "ok": True}]},
            },
            headers=good,
        )
        self.assertEqual(case.status_code, 200, case.text)
        self.assertEqual(case.json()["case"]["metrics"]["wsPing"]["medianOkMs"], 1.3)
        # Standalone /api/bench/* remains 404 in integrated mode even with token
        self.assertEqual(self.client.get("/api/bench/runs", headers={"Cookie": "x=1"}).status_code, 404)
        self.assertEqual(self.client.delete(f"/internal/bench/runs/{rid}", headers=good).status_code, 200)
        self.assertEqual(self.client.get(f"/internal/bench/runs/{rid}", headers=good).status_code, 404)

    def test_lifespan_fails_closed_when_standalone_off_without_token(self):
        env = {
            "VNM_NATIVE_LOCAL_TOKEN": "standalone-token-123",
            "VNM_NATIVE_STANDALONE_UI": "0",
        }
        with patch.dict(os.environ, env, clear=True):
            async def run_ls():
                async with main.lifespan(main.app):
                    pass
            with self.assertRaises(RuntimeError):
                asyncio.run(run_ls())

        # 20 chars passes legacy >=16 rule but must fail hardened >=32 rule.
        with patch.dict(os.environ, {**env, "NATIVE_INTERNAL_TOKEN": "x" * 20}, clear=True):
            async def run_ls_short():
                async with main.lifespan(main.app):
                    pass
            with self.assertRaises(RuntimeError):
                asyncio.run(run_ls_short())


if __name__ == "__main__":
    unittest.main()
