"""Unit tests for game-exit handling in runtime entry.py.

Run inside the runtime container image (has aiortc/libX11), mounting entry.py and
this file. Does not start Xvfb or real game processes.
"""

import asyncio
import json
import os
import sys
import unittest
from pathlib import Path

os.environ.setdefault("SIGNAL_TOKEN", "test-token")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import entry  # noqa: E402


class FakeProc:
    def __init__(self, code):
        self._code = code

    async def wait(self):
        return self._code


class FakeWs:
    closed = False

    def __init__(self):
        self.sent = []

    async def send_str(self, payload):
        self.sent.append(json.loads(payload))


class WatchGameExitTests(unittest.IsolatedAsyncioTestCase):
    async def test_game_exit_sends_ws_message_and_sets_stop_event(self):
        s = entry.NativeSession()
        s.stop_event = asyncio.Event()
        ws = FakeWs()
        s.active_peer = {"ws": ws, "pc": None}
        # Shorten the post-message grace delay for unit test.
        orig_sleep = asyncio.sleep

        async def fast_sleep(_seconds):
            await orig_sleep(0)

        import unittest.mock as mock
        with mock.patch.object(asyncio, "sleep", side_effect=fast_sleep):
            await s._watch_game(FakeProc(0))

        self.assertTrue(s.stop_event.is_set(), "stop_event must be set so main() exits cleanly")
        self.assertEqual(ws.sent, [{"type": "game-exit", "code": 0}])
        self.assertEqual(Path("/tmp/vnm-game-exit-code").read_text(), "0")

    async def test_game_exit_without_peer_still_stops(self):
        s = entry.NativeSession()
        s.stop_event = asyncio.Event()
        s.active_peer = None
        await s._watch_game(FakeProc(15))
        self.assertTrue(s.stop_event.is_set())
        self.assertEqual(Path("/tmp/vnm-game-exit-code").read_text(), "15")


if __name__ == "__main__":
    unittest.main()
