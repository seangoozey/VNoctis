import unittest
from types import SimpleNamespace

from fastapi.testclient import TestClient

import main
from config import settings_from_env


class ApiAuthAndProxyTests(unittest.TestCase):
    def setUp(self):
        settings = settings_from_env({"VNM_NATIVE_LOCAL_TOKEN": "unit-test-token-123"})
        self.previous = (getattr(main.app.state, "settings", None), getattr(main.app.state, "manager", None))
        fake_manager = SimpleNamespace(
            list_games=lambda: [{"id": "ac", "ready": True}],
            list_sessions=lambda: [],
            create_session=lambda game_id, resolution=None: {"id": "s1", "gameId": game_id},
            stop_session=lambda sid, reason="user": True,
            get_session_for_proxy=lambda sid: (_ for _ in ()).throw(Exception("not running")),
        )

        async def async_list_games():
            return [{"id": "ac", "ready": True}]

        async def async_list_sessions():
            return []

        fake_manager.list_games = async_list_games
        fake_manager.list_sessions = async_list_sessions
        self.fake_manager = fake_manager
        main.app.state.settings = settings
        main.app.state.manager = fake_manager
        # Do not use context manager -> lifespan (and Docker startup) never runs.
        self.client = TestClient(main.app)

    def tearDown(self):
        main.app.state.settings, main.app.state.manager = self.previous
        self.client.close()

    def test_login_and_cookie_gates_api(self):
        self.assertEqual(self.client.get("/api/games").status_code, 401)
        bad = self.client.post("/api/login", json={"token": "wrong"})
        self.assertEqual(bad.status_code, 401)
        ok = self.client.post("/api/login", json={"token": "unit-test-token-123"})
        self.assertEqual(ok.status_code, 200)
        games = self.client.get("/api/games")
        self.assertEqual(games.status_code, 200)
        self.assertEqual(games.json()["items"][0]["id"], "ac")

    def test_bearer_token_also_accepted(self):
        r = self.client.get("/api/sessions", headers={"Authorization": "Bearer unit-test-token-123"})
        self.assertEqual(r.status_code, 200)

    def test_session_root_redirects_to_trailing_slash(self):
        self.client.post("/api/login", json={"token": "unit-test-token-123"})
        r = self.client.get("/s/abc123?path=s/abc123/websockify", follow_redirects=False)
        self.assertEqual(r.status_code, 307)
        self.assertTrue(r.headers["location"].startswith("/s/abc123/?"))


if __name__ == "__main__":
    unittest.main()
