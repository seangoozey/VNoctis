import asyncio
import json
import unittest
from unittest.mock import patch

from starlette.websockets import WebSocketState

import main as main_mod


class FakeBrowserWS:
    def __init__(self):
        self.client_state = WebSocketState.CONNECTED
        self.headers = {}
        self.sent_text = []
        self.close_calls = []
        self._block = asyncio.Event()

    async def accept(self):
        pass

    async def receive(self):
        await self._block.wait()
        return {"type": "websocket.disconnect", "code": 1000}

    async def send_text(self, text):
        self.sent_text.append(text)

    async def send_bytes(self, data):
        pass

    async def close(self, code=1000, reason=""):
        self.close_calls.append((code, reason))
        self.client_state = WebSocketState.DISCONNECTED


class FakeUpstreamWS:
    def __init__(self, close_code=1000, close_reason="", messages=None):
        self.close_code = close_code
        self.close_reason = close_reason
        self.protocol = type("P", (), {"close_code": close_code, "close_reason": close_reason})()
        self._messages = list(messages or [])
        self._done = asyncio.Event()
        self.closed_with = []

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self._messages:
            return self._messages.pop(0)
        await self._done.wait()
        raise StopAsyncIteration

    async def send(self, text):
        pass

    async def close(self, code=1000, reason=""):
        self.closed_with.append((code, reason))
        self._done.set()


class FakeSettingsManager:
    settings = {
        "lan_ip": "192.168.50.10",
        "advertise_ip": "",
    }

    def __init__(self, session):
        self.sessions = {session["id"]: session}


class WSBridgeClosePropagationTests(unittest.IsolatedAsyncioTestCase):
    def _make_session(self):
        return {
            "id": "s-bridge-1",
            "mode": "webrtc",
            "status": "running",
            "ip": "172.20.0.5",
            "signalToken": "token",
            "activeStreams": 0,
            "lastViewerAt": 0,
            "hostUdpPort": 40000,
        }

    def test_safe_ws_close_code_never_emits_reserved_codes(self):
        self.assertEqual(main_mod._safe_ws_close_code(1006), 1000)
        self.assertEqual(main_mod._safe_ws_close_code(1005), 1000)
        self.assertEqual(main_mod._safe_ws_close_code(1015), 1000)
        self.assertEqual(main_mod._safe_ws_close_code(4420), 4420)
        self.assertEqual(main_mod._safe_ws_close_code(4404), 4404)
        self.assertEqual(main_mod._safe_ws_close_code(999, 1011), 1011)

    async def test_upstream_takeover_close_code_and_reason_reach_browser(self):
        session = self._make_session()
        browser = FakeBrowserWS()
        upstream = FakeUpstreamWS(close_code=4420, close_reason="Session opened on another device")
        upstream._done.set()

        with patch.object(main_mod.websockets, "connect", return_value=asyncio.Future()) as mock_connect:
            async def _fake_connect(*args, **kwargs):
                return upstream
            mock_connect.side_effect = _fake_connect
            fake_mgr = FakeSettingsManager(session)
            orig_mgr = getattr(main_mod.app.state, "manager", None)
            main_mod.app.state.manager = fake_mgr
            try:
                await asyncio.wait_for(main_mod._run_webrtc_proxy(browser, session["id"], True), timeout=5)
            finally:
                main_mod.app.state.manager = orig_mgr

        self.assertTrue(browser.close_calls, "browser socket was closed")
        self.assertEqual(browser.close_calls[-1], (4420, "Session opened on another device"))
        self.assertEqual(len(session["_end_callbacks"]), 0, "end callback deregistered in finally")

    async def test_stop_session_admin_callback_sends_reason_message_and_4423(self):
        session = self._make_session()
        browser = FakeBrowserWS()
        upstream = FakeUpstreamWS(close_code=4423, close_reason="Session ended by an administrator")

        async def fake_connect(*args, **kwargs):
            return upstream

        fake_mgr = FakeSettingsManager(session)
        orig_mgr = getattr(main_mod.app.state, "manager", None)
        main_mod.app.state.manager = fake_mgr
        bridge_task = None
        try:
            with patch.object(main_mod.websockets, "connect", side_effect=fake_connect):
                bridge_task = asyncio.create_task(main_mod._run_webrtc_proxy(browser, session["id"], True))
                for _ in range(50):
                    if session.get("_end_callbacks"):
                        break
                    await asyncio.sleep(0.02)
                self.assertTrue(session.get("_end_callbacks"), "bridge registered an end callback")

                # Simulate SessionManager.stop_session firing callbacks with reason='admin'.
                for cb in list(session["_end_callbacks"]):
                    await cb("admin")
                upstream._done.set()
                await asyncio.wait_for(bridge_task, timeout=5)
        finally:
            main_mod.app.state.manager = orig_mgr
            if bridge_task and not bridge_task.done():
                bridge_task.cancel()

        reasons = [json.loads(t).get("reason") for t in browser.sent_text if t.startswith("{") and "reason" in t]
        self.assertIn("admin", reasons)
        self.assertTrue(any(c == 4423 for c, _ in browser.close_calls), browser.close_calls)


if __name__ == "__main__":
    unittest.main()
