import asyncio
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from config import discover_library_games, settings_from_env, validate_catalog
from sessions import (
    SessionError,
    SessionManager,
    basic_auth_header,
    kasm_http_url,
    kasm_ws_url,
    rewrite_sdp_for_loopback,
)


def base_settings(**overrides):
    env = {
        "VNM_NATIVE_LOCAL_TOKEN": "test-token-123",
        "VNM_NATIVE_MAX_SESSIONS": "2",
        "VNM_NATIVE_IDLE_TIMEOUT_SECONDS": "60",
    }
    env.update(overrides)
    settings = settings_from_env(env)
    settings["catalog"] = [
        {
            "id": "ac",
            "title": "Another Chance",
            "launchScript": "AnotherChance.sh",
            "volume": "vnm-native-game-ac",
            "sourceDir": "/library/ac",
        }
    ]
    return settings


class ConfigTests(unittest.TestCase):
    def test_catalog_rejects_traversal_and_bad_entries(self):
        bad = [
            {"id": "ok", "launchScript": "../evil.sh", "volume": "vol", "sourceDir": "/library/ok"},
            {"id": "../bad", "launchScript": "game.sh", "volume": "vol", "sourceDir": "/library/ok"},
            {"id": "ok2", "launchScript": "game.sh", "volume": "bad vol!", "sourceDir": "/library/ok"},
            {"id": "ok3", "launchScript": "game.sh", "volume": "vol3", "sourceDir": "/etc"},
        ]
        self.assertEqual(validate_catalog(bad), [])

    def test_token_minimum_length_and_session_clamps(self):
        s = settings_from_env({"VNM_NATIVE_LOCAL_TOKEN": "short", "VNM_NATIVE_MAX_SESSIONS": "0"})
        self.assertEqual(s["token"], "vnm-native-local-dev")
        self.assertEqual(s["max_sessions"], 1)
    def test_gpu_fps_and_wsl_lib_flags(self):
        s = settings_from_env({})
        self.assertFalse(s["gpu_enabled"])
        self.assertFalse(s["wsl_gpu_libs"])
        self.assertEqual(s["game_fps"], 30)
        s2 = settings_from_env({
            "VNM_NATIVE_GPU": "true", "VNM_NATIVE_WSL_GPU_LIBS": "1", "VNM_NATIVE_GAME_FPS": "45",
        })
        self.assertTrue(s2["gpu_enabled"])
        self.assertTrue(s2["wsl_gpu_libs"])
        self.assertEqual(s2["game_fps"], 45)
        s3 = settings_from_env({"VNM_NATIVE_AUDIO": "0", "VNM_NATIVE_LP_THREADS": "8"})
        self.assertFalse(s3["audio_enabled"])
        self.assertEqual(s3["lp_threads"], 8)
        self.assertTrue(settings_from_env({})["audio_enabled"])
        self.assertEqual(settings_from_env({})["video_capture"], "direct")
        self.assertEqual(settings_from_env({"VNM_VIDEO_CAPTURE": "ffmpeg"})["video_capture"], "ffmpeg")
        self.assertEqual(settings_from_env({"VNM_VIDEO_CAPTURE": "bogus"})["video_capture"], "direct")
        self.assertEqual(settings_from_env({})["gl_mode"], "cpu")
        self.assertEqual(settings_from_env({"VNM_NATIVE_GL_MODE": "VGL"})["gl_mode"], "vgl")
        self.assertEqual(settings_from_env({"VNM_NATIVE_GL_MODE": "bogus"})["gl_mode"], "cpu")
        self.assertEqual(settings_from_env({})["vgl_display"], "egl0")
        self.assertEqual(settings_from_env({"VNM_NATIVE_VGL_DISPLAY": "egl1"})["vgl_display"], "egl1")
        self.assertEqual(settings_from_env({"VNM_NATIVE_GAME_FPS": "999"})["game_fps"], 60)


class HelperTests(unittest.TestCase):
    def test_urls_and_basic_auth(self):
        self.assertEqual(kasm_http_url("10.0.0.2", "/index.html", "a=1"), "https://10.0.0.2:6901/index.html?a=1")
        self.assertEqual(kasm_http_url("10.0.0.2", "index.html"), "https://10.0.0.2:6901/index.html")
        self.assertEqual(kasm_ws_url("10.0.0.2", "websockify"), "wss://10.0.0.2:6901/websockify")
        self.assertEqual(basic_auth_header("pw"), "Basic a2FzbV91c2VyOnB3")


class FakeContainer:
    id = "fake-container-id-1234567890"

    def stop(self, timeout=10):
        return None

    def remove(self, force=True):
        return None


class FakeContainers:
    def __init__(self):
        self.by_id = {}

    def run(self, *args, **kwargs):
        self.last_kwargs = kwargs
        return FakeContainer()

    def get(self, container_id):
        if container_id in self.by_id:
            return self.by_id[container_id]
        raise RuntimeError("not found in unit tests")


class FakeImages:
    def __init__(self):
        self.missing = set()
        self.pull_fails = set()
        self.pulled_calls = []
        self.build_calls = []
        self.build_labels = []
        self.labels = {}
        self.build_delay_s = 0.0

    def get(self, name):
        if name in self.missing:
            raise RuntimeError("image not found")
        return {"id": f"sha256:{name}", "Config": {"Labels": self.labels.get(name, {})}}

    def pull(self, image):
        self.pulled_calls.append(image)
        if image in self.pull_fails:
            raise RuntimeError("pull access denied (simulated)")
        self.missing.discard(image)
        return {"status": "pulled"}

    def build(self, path=None, tag=None, **kwargs):
        import time
        if self.build_delay_s:
            time.sleep(self.build_delay_s)
        self.build_calls.append((path, tag, kwargs.get("timeout")))
        self.build_labels.append(kwargs.get("labels"))
        self.labels[tag] = dict(kwargs.get("labels") or {})
        self.missing.discard(tag)
        return ({"id": f"sha256:{tag}"}, iter([{"stream": "Successfully built"}]))


class FakeDocker:
    def __init__(self):
        self.containers = FakeContainers()
        self.images = FakeImages()


class SessionLifecycleTests(unittest.IsolatedAsyncioTestCase):
    def make_manager(self, **overrides):
        mgr = SessionManager(base_settings(**overrides), docker_client=FakeDocker())

        async def fake_seed(entry):
            mgr.seed_status[entry["id"]] = {"status": "ready", "detail": "Staged"}

        mgr.seed_status["ac"] = {"status": "ready", "detail": "Staged"}
        return mgr

    async def test_session_limit_enforced(self):
        mgr = self.make_manager(VNM_NATIVE_MAX_SESSIONS="1")
        # Patch Path ops under /saves so unit tests don't touch host root paths.
        async def noop_monitor(self, sid):
            return None

        with patch("sessions.Path") as mock_path, patch("os.makedirs"), patch("os.chown"), patch.object(
            SessionManager, "_monitor_session", new=noop_monitor
        ):
            mock_path.return_value.__truediv__.return_value = mock_path.return_value
            s1 = await mgr.create_session("ac")
            self.assertEqual(s1["status"], "starting")
            with self.assertRaises(SessionError) as ctx:
                await mgr.create_session("ac")
            self.assertEqual(ctx.exception.status_code, 409)

    async def test_missing_runtime_image_gives_actionable_error(self):
        mgr = self.make_manager(
            VNM_NATIVE_MAX_SESSIONS="5",
            VNM_NATIVE_AUTO_PULL_RUNTIME="0",
            VNM_NATIVE_AUTO_BUILD_RUNTIME="0",
        )
        mgr._docker_client.images.missing.add(mgr.settings["webrtc_runtime_image"])

        async def noop_monitor(self, sid):
            return None

        with patch("sessions.Path") as mock_path, patch("os.makedirs"), patch("os.chown"), patch.object(
            SessionManager, "_monitor_session", new=noop_monitor
        ):
            mock_path.return_value.__truediv__.return_value = mock_path.return_value
            with self.assertRaises(SessionError) as ctx:
                await mgr.create_session("ac", mode="webrtc")
            self.assertEqual(ctx.exception.status_code, 500)
            self.assertIn("not built/present", str(ctx.exception))
            self.assertIn("docker build -t", str(ctx.exception))
            self.assertIn("VNM_NATIVE_WEBRTC_IMAGE", str(ctx.exception))
            # Container must NOT be created or pushed to daemon when image missing.
            self.assertIsNone(getattr(mgr._docker_client.containers, "last_kwargs", None))

    async def test_missing_runtime_image_pull_fail_falls_back_to_source_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "Dockerfile").write_text("FROM scratch\n", encoding="utf-8")
            mgr = self.make_manager(
                VNM_NATIVE_MAX_SESSIONS="5",
                VNM_NATIVE_AUTO_PULL_RUNTIME="1",
                VNM_NATIVE_AUTO_BUILD_RUNTIME="1",
                VNM_NATIVE_RUNTIME_AUTO_REBUILD="0",
                VNM_NATIVE_RUNTIME_BUILD_CONTEXT=tmp,
            )
            image = mgr.settings["webrtc_runtime_image"]
            mgr._docker_client.images.missing.add(image)
            mgr._docker_client.images.pull_fails.add(image)

            async def noop_monitor(self, sid):
                return None

            with patch("os.makedirs"), patch("os.chown"), patch.object(
                SessionManager, "_monitor_session", new=noop_monitor
            ):
                s = await mgr.create_session("ac", mode="webrtc")
            self.assertEqual(s["status"], "starting")
            self.assertEqual(mgr._docker_client.images.pulled_calls, [image])
            self.assertEqual(len(mgr._docker_client.images.build_calls), 1)
            self.assertEqual(mgr._docker_client.images.build_calls[0][0], tmp)
            self.assertEqual(mgr._docker_client.images.build_calls[0][2], 1800)
            self.assertEqual(mgr.runtime_image_state["result"], "built")

    async def test_ensure_runtime_image_concurrent_builds_coalesce(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "Dockerfile").write_text("FROM scratch\n", encoding="utf-8")
            mgr = self.make_manager(
                VNM_NATIVE_AUTO_PULL_RUNTIME="0",
                VNM_NATIVE_AUTO_BUILD_RUNTIME="1",
                VNM_NATIVE_RUNTIME_BUILD_CONTEXT=tmp,
            )
            image = mgr.settings["webrtc_runtime_image"]
            mgr._docker_client.images.missing.add(image)
            mgr._docker_client.images.build_delay_s = 0.05

            results = await asyncio.gather(*(mgr.ensure_runtime_image() for _ in range(6)))
            self.assertEqual(results.count("built"), 1, results)
            self.assertTrue(all(r in ("built", "present") for r in results), results)
            self.assertEqual(len(mgr._docker_client.images.build_calls), 1)
            # Subsequent calls after image exists do zero extra work.
            again = await mgr.ensure_runtime_image()
            self.assertEqual(again, "present")
            self.assertEqual(len(mgr._docker_client.images.build_calls), 1)

    async def test_runtime_auto_rebuild_explicit_off_ignores_source_hash(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "Dockerfile").write_text("FROM scratch\n", encoding="utf-8")
            mgr = self.make_manager(
                VNM_NATIVE_AUTO_PULL_RUNTIME="0",
                VNM_NATIVE_AUTO_BUILD_RUNTIME="1",
                VNM_NATIVE_RUNTIME_AUTO_REBUILD="0",
                VNM_NATIVE_RUNTIME_BUILD_CONTEXT=tmp,
            )
            mgr._docker_client.images.labels[mgr.settings["webrtc_runtime_image"]] = {}
            result = await mgr.ensure_runtime_image()
            self.assertEqual(result, "present")
            self.assertEqual(mgr._docker_client.images.build_calls, [])

    async def test_runtime_auto_rebuild_default_on_source_managed_skips_pull(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "Dockerfile").write_text("FROM scratch\n", encoding="utf-8")
            mgr = self.make_manager(
                VNM_NATIVE_AUTO_PULL_RUNTIME="1",
                VNM_NATIVE_AUTO_BUILD_RUNTIME="1",
                VNM_NATIVE_RUNTIME_BUILD_CONTEXT=tmp,
            )
            image = mgr.settings["webrtc_runtime_image"]
            mgr._docker_client.images.missing.add(image)
            result = await mgr.ensure_runtime_image()
            self.assertEqual(result, "built")
            self.assertEqual(mgr._docker_client.images.pulled_calls, [], "source-managed initial build skips registry pull")
            self.assertEqual(
                mgr._docker_client.images.labels[image]["vnm.native.runtime-src-sha256"],
                mgr._runtime_source_hash(tmp),
            )
            again = await mgr.ensure_runtime_image()
            self.assertEqual(again, "present")

    async def test_runtime_auto_rebuild_tracks_source_hash_and_coalesces(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "Dockerfile").write_text("FROM scratch\n", encoding="utf-8")
            mgr = self.make_manager(
                VNM_NATIVE_AUTO_PULL_RUNTIME="1",
                VNM_NATIVE_AUTO_BUILD_RUNTIME="1",
                VNM_NATIVE_RUNTIME_AUTO_REBUILD="1",
                VNM_NATIVE_RUNTIME_BUILD_CONTEXT=tmp,
            )
            image = mgr.settings["webrtc_runtime_image"]
            # Unlabeled pre-existing local image is stale -> rebuilt once without pulling.
            r1 = await mgr.ensure_runtime_image()
            self.assertEqual(r1, "rebuilt")
            self.assertEqual(len(mgr._docker_client.images.build_calls), 1)
            self.assertEqual(mgr._docker_client.images.pulled_calls, [], "source rebuild skips registry pull")
            label_hash = mgr._docker_client.images.labels[image]["vnm.native.runtime-src-sha256"]
            self.assertEqual(label_hash, mgr._runtime_source_hash(tmp))

            # Unchanged source -> present, no extra build or pull.
            r2 = await mgr.ensure_runtime_image()
            self.assertEqual(r2, "present")
            self.assertEqual(len(mgr._docker_client.images.build_calls), 1)

            # Changed source -> concurrent callers coalesce into exactly one rebuild.
            Path(tmp, "entry.py").write_text("# changed\n", encoding="utf-8")
            results = await asyncio.gather(*(mgr.ensure_runtime_image() for _ in range(5)))
            self.assertEqual(results.count("rebuilt"), 1, results)
            self.assertTrue(all(r in ("rebuilt", "present") for r in results), results)
            self.assertEqual(len(mgr._docker_client.images.build_calls), 2)
            self.assertEqual(mgr._docker_client.images.pulled_calls, [])

    async def test_bitrate_applies_per_session_env(self):
        mgr = self.make_manager(VNM_NATIVE_MAX_SESSIONS="5")

        async def noop_monitor(self, sid):
            return None

        with patch("sessions.Path") as mock_path, patch("os.makedirs"), patch("os.chown"), patch.object(
            SessionManager, "_monitor_session", new=noop_monitor
        ):
            mock_path.return_value.__truediv__.return_value = mock_path.return_value
            s_default = await mgr.create_session("ac")
            self.assertEqual(s_default["bitrateMbps"], 12.0)
            self.assertEqual(mgr._docker().containers.last_kwargs["environment"]["VNM_VIDEO_BITRATE"], "12000000")

            s_custom = await mgr.create_session("ac", "1280x720", "webrtc", 20.5)
            self.assertEqual(s_custom["bitrateMbps"], 20.5)
            self.assertEqual(mgr._docker().containers.last_kwargs["environment"]["VNM_VIDEO_BITRATE"], "20500000")

            s_clamped = await mgr.create_session("ac", "1280x720", "webrtc", 99)
            self.assertEqual(s_clamped["bitrateMbps"], 30.0)
            self.assertEqual(mgr._docker().containers.last_kwargs["environment"]["VNM_VIDEO_BITRATE"], "30000000")

    async def test_native_linux_gpu_adds_graphics_capability_not_on_wsl(self):
        for label, gpu, wsl, expect_caps in (
            ("linux gpu", True, False, True),
            ("wsl gpu", True, True, False),
            ("cpu only", False, False, False),
        ):
            mgr = self.make_manager(VNM_NATIVE_GPU="1" if gpu else "0", VNM_NATIVE_WSL_GPU_LIBS="1" if wsl else "0")

            async def noop_monitor(self, sid):
                return None

            with self.subTest(label=label), patch("sessions.Path") as mock_path, patch("os.makedirs"), patch("os.chown"), patch.object(
                SessionManager, "_monitor_session", new=noop_monitor
            ):
                mock_path.return_value.__truediv__.return_value = mock_path.return_value
                await mgr.create_session("ac", "1280x720", "webrtc")
                env = mgr._docker().containers.last_kwargs["environment"]
                self.assertEqual(env.get("VNM_VIDEO_CAPTURE"), "direct")
                self.assertEqual(env.get("VNM_GL_MODE"), "cpu")
                self.assertEqual(env.get("VNM_VGL_DISPLAY"), "egl0")
                if expect_caps:
                    self.assertEqual(env.get("NVIDIA_DRIVER_CAPABILITIES"), "compute,utility,graphics")
                else:
                    self.assertNotIn("NVIDIA_DRIVER_CAPABILITIES", env)

    async def test_idle_reaper_skips_viewed_sessions(self):
        mgr = self.make_manager(VNM_NATIVE_IDLE_TIMEOUT_SECONDS="60")
        mgr.sessions = {
            "viewed": {
                "id": "viewed", "status": "running", "activeStreams": 1, "lastViewerAt": 0, "containerId": "c-viewed",
                "createdAt": 0, "title": "A", "gameId": "ac", "userId": "u", "resolution": "1280x720",
            },
            "idle": {
                "id": "idle", "status": "running", "activeStreams": 0, "lastViewerAt": 0, "containerId": "c-idle",
                "createdAt": 0, "title": "B", "gameId": "ac", "userId": "u", "resolution": "1280x720",
            },
        }
        reaped = await mgr.reap_idle_once(now=100)
        self.assertEqual(reaped, ["idle"])
        self.assertIn("viewed", mgr.sessions)
        self.assertNotIn("idle", mgr.sessions)

    async def test_proxy_refuses_non_running_session(self):
        mgr = self.make_manager()
        mgr.sessions["s1"] = {"id": "s1", "status": "exited", "ip": "10.0.0.9"}
        with self.assertRaises(SessionError) as ctx:
            mgr.get_session_for_proxy("s1")
        self.assertEqual(ctx.exception.status_code, 409)

    async def test_game_log_reads_docker_logs_for_exited_container_without_exec(self):
        class ExitedContainer:
            attrs = {"State": {"Status": "exited", "ExitCode": 1}}

            def reload(self):
                return None

            def exec_run(self, *args, **kwargs):
                raise AssertionError("exec_run must never be called on an exited container")

            def logs(self, tail=100):
                return b"Traceback (most recent call last):\nRuntimeError: simulated startup crash\n"

        mgr = self.make_manager()
        mgr._docker().containers.by_id["dead-cid"] = ExitedContainer()
        mgr.sessions["s-dead"] = {"id": "s-dead", "status": "exited", "containerId": "dead-cid"}
        log = await mgr.game_log("s-dead")
        self.assertIn("RuntimeError: simulated startup crash", log)
        self.assertNotIn("Could not read game log: 409", log)


class SdpRewriteTests(unittest.TestCase):
    SDP = (
        "v=0\r\n"
        "a=candidate:1 1 udp 2130706431 172.18.0.4 10000 typ host generation 0\r\n"
        "a=candidate:2 1 udp 2130706431 192.168.50.50 54321 typ srflx raddr 172.18.0.4 rport 10000\r\n"
        "a=candidate:3 1 udp 2130706431 abcd-123.local 10000 typ host generation 0\r\n"
        "m=video 10000 UDP/TLS/RTP/SAVPF 96\r\n"
    )

    def test_rewrites_host_candidate_and_drops_others(self):
        out = rewrite_sdp_for_loopback(self.SDP, 61234)
        self.assertIn("a=candidate:1 1 udp 2130706431 127.0.0.1 61234 typ host generation 0\r\n", out)
        self.assertNotIn("typ srflx", out)
        self.assertNotIn(".local", out)
        self.assertIn("m=video 10000", out)

    def test_strips_mdns_only_for_offers(self):
        out = rewrite_sdp_for_loopback(self.SDP, None, strip_mdns=True)
        self.assertNotIn(".local", out)
        self.assertIn("172.18.0.4 10000", out)
        self.assertIn("typ srflx", out)

    def test_rewrites_host_candidate_to_lan_advertise_ip(self):
        out = rewrite_sdp_for_loopback(self.SDP, 45678, advertise_ip="192.168.50.200")
        self.assertIn("a=candidate:1 1 udp 2130706431 192.168.50.200 45678 typ host generation 0\r\n", out)
        self.assertNotIn("127.0.0.1 45678", out)
        self.assertNotIn("typ srflx", out)


class LanConfigTests(unittest.TestCase):
    def test_lan_defaults_loopback_only(self):
        s = settings_from_env({})
        self.assertEqual(s["bind_ip"], "127.0.0.1")
        self.assertEqual(s["ice_bind_ip"], "127.0.0.1")
        self.assertEqual(s["advertise_ip"], "")
        self.assertEqual(s["ice_servers"], [])

    def test_lan_overrides_and_ice_servers_json(self):
        s = settings_from_env({
            "VNM_NATIVE_BIND": "0.0.0.0",
            "VNM_NATIVE_ICE_SERVERS": '[{"urls":["stun:192.168.50.1:3478"]}]',
        })
        self.assertEqual(s["bind_ip"], "0.0.0.0")
        # ICE UDP bind follows bind_ip unless explicitly overridden.
        self.assertEqual(s["ice_bind_ip"], "0.0.0.0")
        self.assertEqual(s["ice_servers"], [{"urls": ["stun:192.168.50.1:3478"]}])

        s2 = settings_from_env({
            "VNM_NATIVE_BIND": "0.0.0.0",
            "VNM_NATIVE_ICE_BIND_IP": "192.168.50.200",
            "VNM_NATIVE_ADVERTISE_IP": "192.168.50.200",
            "VNM_NATIVE_ICE_SERVERS": "not json",
        })
        self.assertEqual(s2["ice_bind_ip"], "192.168.50.200")
        self.assertEqual(s2["advertise_ip"], "192.168.50.200")
        self.assertEqual(s2["ice_servers"], [])


class LibraryDiscoveryTests(unittest.TestCase):
    def test_discovers_linux_folders_and_picks_matching_binary_script(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ac = root / "AnotherChance-v1.69-pc"
            (ac / "lib" / "linux-x86_64").mkdir(parents=True)
            (ac / "lib" / "linux-x86_64" / "AnotherChance").write_text("")
            (ac / "AnotherChance.sh").write_text("#!/bin/sh")
            (ac / "other-helper.sh").write_text("#!/bin/sh")

            zed = root / "Zed Folder!"
            (zed / "renpy").mkdir(parents=True)
            (zed / "LaunchMe.sh").write_text("#!/bin/sh")

            not_renpy = root / "shell-tests"
            not_renpy.mkdir()
            (not_renpy / "run-tests.sh").write_text("#!/bin/sh")

            (root / "WindowsOnlyGame").mkdir()
            (root / "WindowsOnlyGame" / "game.exe").write_text("")
            hidden = root / ".cache-dir"
            hidden.mkdir()
            (hidden / "thing.sh").write_text("#!/bin/sh")

            found = discover_library_games(root)
            ids = {g["id"] for g in found}
            self.assertEqual(len(found), 2)
            self.assertIn("anotherchance-v1-69-pc", {g["id"] for g in found})
            ac_entry = next(g for g in found if g["launchScript"] == "AnotherChance.sh")
            self.assertEqual(ac_entry["sourceMode"], "library")
            self.assertEqual(ac_entry["gameDir"], str(ac))
            self.assertTrue(ac_entry["hasLinuxLib"])
            self.assertTrue(ids)
            self.assertIn("zed-folder", ids)
            self.assertNotIn("shell-tests", ids)
            # Every discovered entry passes catalog validation against this root.
            cleaned = validate_catalog(found, str(root))
            self.assertEqual(len(cleaned), 2)
            # Non-library entries still reject unsafe volume / sourceDir specs.
            self.assertEqual(validate_catalog([{"id": "x", "launchScript": "x.sh", "volume": "bad vol!", "sourceDir": "/etc"}], str(root)), [])

    def test_bad_discovered_source_dir_rejected(self):
        entry = {"id": "ok", "title": "X", "launchScript": "x.sh", "sourceMode": "library", "sourceDir": "/etc"}
        self.assertEqual(validate_catalog([entry], "/library"), [])


class LibrarySessionTests(unittest.IsolatedAsyncioTestCase):
    async def test_library_session_mounts_library_readonly_without_staging_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            lib = Path(tmp)
            gdir = lib / "CoolGame"
            (gdir / "renpy").mkdir(parents=True)
            (gdir / "CoolGame.sh").write_text("#!/bin/sh")

            settings = base_settings(
                VNM_NATIVE_LIBRARY_DIR=str(lib),
                VNM_NATIVE_LIBRARY_HOST_PATH=str(lib),
            )
            mgr = SessionManager(settings, docker_client=FakeDocker())

            async def noop_monitor(self, sid):
                return None

            with patch("os.makedirs"), patch("os.chown"), patch.object(
                SessionManager, "_stage_fps_overlay"
            ), patch.object(SessionManager, "_monitor_session", new=noop_monitor):
                res = await mgr.rescan_library()
                self.assertEqual(len(res["items"]), 1)
                game = res["items"][0]
                self.assertTrue(game["ready"])
                self.assertEqual(res["library"]["visibleFolders"], 1)

                s = await mgr.create_session(game["id"], "1280x720", "webrtc")
                self.assertEqual(s["status"], "starting")
                kw = mgr._docker().containers.last_kwargs
                vols = kw["volumes"]
                # Library mounted read-only at /library, NOT /game staging volume.
                self.assertIn(str(lib), vols)
                self.assertEqual(vols[str(lib)], {"bind": "/library", "mode": "ro"})
                self.assertFalse(any(v.get("bind") == "/game" for v in vols.values()))
                self.assertEqual(kw["environment"]["GAME_DIR"], str(gdir))
                self.assertEqual(kw["environment"]["GAME_LAUNCH_SCRIPT"], "CoolGame.sh")


if __name__ == "__main__":
    unittest.main()


class SessionFpsAndPortPoolTests(unittest.IsolatedAsyncioTestCase):
    async def test_game_fps_per_session_override_and_clamp(self):
        mgr = SessionManager(base_settings(VNM_NATIVE_MAX_SESSIONS="5"), docker_client=FakeDocker())
        mgr.seed_status["ac"] = {"status": "ready", "detail": "ok"}

        async def noop_monitor(self, sid):
            return None

        with patch("sessions.Path") as mock_path, patch("os.makedirs"), patch("os.chown"), patch.object(
            SessionManager, "_monitor_session", new=noop_monitor
        ):
            mock_path.return_value.__truediv__.return_value = mock_path.return_value
            s60 = await mgr.create_session("ac", "1280x720", "webrtc", 12, game_fps=60)
            self.assertEqual(s60["gameFps"], 60)
            self.assertEqual(mgr._docker().containers.last_kwargs["environment"]["GAME_VIDEO_FPS"], "60")
            s_clamp = await mgr.create_session("ac", "1280x720", "webrtc", 12, game_fps=999)
            self.assertEqual(s_clamp["gameFps"], 60)
            s_default = await mgr.create_session("ac")
            self.assertEqual(s_default["gameFps"], 30)

    def test_parse_udp_port_range_validation(self):
        from config import parse_udp_port_range
        self.assertEqual(parse_udp_port_range("40000-40015"), (40000, 40015))
        self.assertEqual(parse_udp_port_range(" 41000 - 41000 "), (41000, 41000))
        for bad in ("", None, "abc", "80-20000", "5000-4999", "1024-10000", "40000"):
            self.assertIsNone(parse_udp_port_range(bad), bad)

    async def test_udp_port_pool_allocation_and_bind_retry(self):
        docker = FakeDocker()
        real_run = docker.containers.run
        calls = []

        def flaky_run(*args, **kwargs):
            ports = kwargs.get("ports", {})
            mapped = ports.get("10000/udp", (None, None))[1]
            calls.append(mapped)
            if mapped == 40000 and len(calls) == 1:
                raise RuntimeError("Bind for 0.0.0.0:40000 failed: port is already allocated")
            return real_run(*args, **kwargs)

        docker.containers.run = flaky_run
        mgr = SessionManager(base_settings(VNM_NATIVE_MAX_SESSIONS="5", VNM_NATIVE_UDP_PORT_RANGE="40000-40003"), docker_client=docker)
        mgr.seed_status["ac"] = {"status": "ready", "detail": "ok"}

        async def noop_monitor(self, sid):
            return None

        with patch("sessions.Path") as mock_path, patch("os.makedirs"), patch("os.chown"), patch.object(
            SessionManager, "_monitor_session", new=noop_monitor
        ):
            mock_path.return_value.__truediv__.return_value = mock_path.return_value
            s1 = await mgr.create_session("ac")
            # 40000 collided once -> retried on 40001.
            self.assertEqual(s1["hostUdpPort"], 40001)
            self.assertEqual(calls[:2], [40000, 40001])
            s2 = await mgr.create_session("ac")
            # 40001 already used by active session s1 -> allocates 40002 (or 40000 if retry used; 40000 in pool, s2 can take 40000).
            self.assertIn(s2["hostUdpPort"], (40000, 40002))
            self.assertNotEqual(s2["hostUdpPort"], 40001)

    async def test_bench_fault_env_absent_by_default_and_passed_when_set(self):
        import os
        mgr = SessionManager(base_settings(), docker_client=FakeDocker())
        mgr.seed_status["ac"] = {"status": "ready", "detail": "ok"}

        async def noop_monitor(self, sid):
            return None

        with patch("sessions.Path") as mock_path, patch("os.makedirs"), patch("os.chown"), patch.object(
            SessionManager, "_monitor_session", new=noop_monitor
        ):
            mock_path.return_value.__truediv__.return_value = mock_path.return_value
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop("VNM_BENCH_TEST_LAG_MS", None)
                os.environ.pop("VNM_BENCH_TEST_DROP_PCT", None)
                await mgr.create_session("ac")
                env = mgr._docker().containers.last_kwargs["environment"]
                self.assertNotIn("VNM_BENCH_TEST_LAG_MS", env)
                self.assertNotIn("VNM_BENCH_TEST_DROP_PCT", env)
            with patch.dict(os.environ, {"VNM_BENCH_TEST_LAG_MS": "150", "VNM_BENCH_TEST_DROP_PCT": "40"}):
                await mgr.create_session("ac")
                env = mgr._docker().containers.last_kwargs["environment"]
                self.assertEqual(env["VNM_BENCH_TEST_LAG_MS"], "150")
                self.assertEqual(env["VNM_BENCH_TEST_DROP_PCT"], "40")

    async def test_skip_splash_sets_renpy_env_only_when_requested(self):
        mgr = SessionManager(base_settings(), docker_client=FakeDocker())
        mgr.seed_status["ac"] = {"status": "ready", "detail": "ok"}

        async def noop_monitor(self, sid):
            return None

        with patch("sessions.Path") as mock_path, patch("os.makedirs"), patch("os.chown"), patch.object(
            SessionManager, "_monitor_session", new=noop_monitor
        ):
            mock_path.return_value.__truediv__.return_value = mock_path.return_value
            s_off = await mgr.create_session("ac")
            env_off = mgr._docker().containers.last_kwargs["environment"]
            self.assertFalse(s_off["skipSplash"])
            self.assertNotIn("RENPY_SKIP_SPLASHSCREEN", env_off)

            s_on = await mgr.create_session("ac", skip_splash=True)
            env_on = mgr._docker().containers.last_kwargs["environment"]
            self.assertTrue(s_on["skipSplash"])
            self.assertEqual(env_on["RENPY_SKIP_SPLASHSCREEN"], "1")


class RebuildAndExitCleanupTests(unittest.IsolatedAsyncioTestCase):
    def make_mgr(self, tmp=None, **overrides):
        env = {"VNM_NATIVE_RUNTIME_BUILD_CONTEXT": tmp or "/nonexistent-ctx"}
        env.update(overrides)
        return SessionManager(base_settings(**env), docker_client=FakeDocker())

    async def test_rebuild_runtime_image_requires_dockerfile_and_stamps_label(self):
        with tempfile.TemporaryDirectory() as tmp:
            mgr = self.make_mgr(tmp)
            with self.assertRaises(SessionError) as ctx:
                await mgr.rebuild_runtime_image()
            self.assertEqual(ctx.exception.status_code, 400)

            Path(tmp, "Dockerfile").write_text("FROM scratch\n", encoding="utf-8")
            r = await mgr.rebuild_runtime_image()
            self.assertEqual(r, "rebuilt")
            self.assertEqual(mgr.runtime_image_state["result"], "rebuilt")
            image = mgr.settings["webrtc_runtime_image"]
            self.assertEqual(
                mgr._docker_client.images.labels[image]["vnm.native.runtime-src-sha256"],
                mgr._runtime_source_hash(tmp),
            )

    async def test_finalize_exited_container_removes_stopped_and_caches_logs(self):
        from unittest.mock import MagicMock
        mgr = self.make_mgr()
        cid = "deadbeef1234567890"

        class ExitedContainer:
            attrs = {"State": {"Status": "exited", "ExitCode": 1}}

            def __init__(self):
                self.removed = False

            def reload(self):
                return None

            def logs(self, tail=300):
                return b"overlay failure traceback\n"

            def remove(self, force=True):
                self.removed = True

        cont = ExitedContainer()
        mgr._docker_client.containers.by_id[cid] = cont
        session = {"id": "ex1", "status": "exited", "containerId": cid}
        mgr.sessions["ex1"] = session

        await mgr._finalize_exited_container(session)
        self.assertTrue(cont.removed, "exited container removed after log capture")
        self.assertIn("overlay failure traceback", session.get("gameLogText", ""))
        # Remove from fake docker registry: game_log still serves cached text.
        del mgr._docker_client.containers.by_id[cid]
        log_text = await mgr.game_log("ex1")
        self.assertIn("overlay failure traceback", log_text)

        # Running container must never be removed by helper.
        running = MagicMock()
        running.attrs = {"State": {"Status": "running"}}
        mgr._docker_client.containers.by_id["livecid"] = running
        mgr._sync_remove_container_if_stopped("livecid")
        running.remove.assert_not_called()


class StopReasonTests(unittest.IsolatedAsyncioTestCase):
    def make_manager(self, **env):
        settings = base_settings(**env)
        mgr = SessionManager(settings)
        mgr._sync_stop_container = lambda cid: None
        return mgr

    async def test_stop_session_notifies_callbacks_before_container_stop(self):
        mgr = self.make_manager()
        order = []
        mgr._sync_stop_container = lambda cid: order.append("stop_container")

        async def on_end(reason):
            order.append(f"notify:{reason}")

        mgr.sessions["s-admin"] = {
            "id": "s-admin", "status": "running", "activeStreams": 1, "lastViewerAt": 0,
            "containerId": "c-admin", "createdAt": 0, "title": "Game A", "gameId": "g1",
            "userId": "u1", "resolution": "1280x720", "_end_callbacks": {on_end},
        }
        self.assertTrue(await mgr.stop_session("s-admin", reason="admin"))
        self.assertEqual(order, ["notify:admin", "stop_container"])
        self.assertNotIn("s-admin", mgr.sessions)
        self.assertEqual(mgr.recent_stop("s-admin"), {"id": "s-admin", "status": "stopped", "stopReason": "admin"})
        self.assertIsNone(mgr.recent_stop("nonexistent"))

    async def test_idle_reap_records_idle_stop_reason(self):
        mgr = self.make_manager(VNM_NATIVE_IDLE_TIMEOUT_SECONDS="60")
        mgr.sessions["s-idle"] = {
            "id": "s-idle", "status": "running", "activeStreams": 0, "lastViewerAt": 0,
            "containerId": "c-idle", "createdAt": 0, "title": "Game A", "gameId": "g1",
            "userId": "u1", "resolution": "1280x720",
        }
        reaped = await mgr.reap_idle_once(now=100)
        self.assertEqual(reaped, ["s-idle"])
        self.assertEqual(mgr.recent_stop("s-idle")["stopReason"], "idle")

    async def test_unknown_stop_reason_falls_back_to_user(self):
        mgr = self.make_manager()
        mgr.sessions["s-u"] = {
            "id": "s-u", "status": "running", "activeStreams": 0, "lastViewerAt": 0,
            "containerId": "c-u", "createdAt": 0, "title": "Game A", "gameId": "g1",
            "userId": "u1", "resolution": "1280x720",
        }
        await mgr.stop_session("s-u", reason="weird")
        self.assertEqual(mgr.recent_stop("s-u")["stopReason"], "user")
