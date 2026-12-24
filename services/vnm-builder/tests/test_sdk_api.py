import io
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace
import zipfile

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import main
from sdk_manager import RenPySDKManager


def web_zip_bytes():
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as archive:
        archive.writestr("CubismSdkForWeb-5-test/Core/live2dcubismcore.js", "web runtime")
    return data.getvalue()


class BuilderImageTests(unittest.TestCase):
    def test_builder_image_includes_and_verifies_legacy_opengl_runtime(self):
        dockerfile = (Path(__file__).resolve().parents[1] / "Dockerfile").read_text(encoding="utf-8")
        for package in ("libgl1", "libglx-mesa0", "libgl1-mesa-dri"):
            self.assertIn(package, dockerfile)
        self.assertIn("ldconfig -p", dockerfile)
        self.assertIn("libGL\\.so\\.1", dockerfile)


class SDKSupportAPITests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        default = Path(self.temporary.name) / "default"
        (default / "web").mkdir(parents=True)
        (default / "web/index.html").write_text("web", encoding="utf-8")
        (default / "renpy.sh").write_text("#!/bin/sh\n", encoding="utf-8")
        self.manager = RenPySDKManager(default, "8.5.2.26010301")
        self.previous_builder = main.builder
        main.builder = SimpleNamespace(sdk_manager=self.manager)
        self.client = TestClient(main.app)

    def tearDown(self):
        self.client.close()
        main.builder = self.previous_builder
        self.temporary.cleanup()

    def test_raw_support_upload_is_validated_persisted_and_reported(self):
        response = self.client.post(
            "/sdk/support/web",
            content=web_zip_bytes(),
            headers={"Content-Type": "application/zip"},
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["support"]["web"])
        self.assertEqual(
            (self.manager.default_path / "lib/web/live2dcubismcore.js").read_text(),
            "web runtime",
        )
        status = self.client.get("/sdk")
        self.assertEqual(status.status_code, 200)
        self.assertTrue(status.json()["support"]["web"])

        invalid = self.client.post("/sdk/support/web", content=b"not a zip")
        self.assertEqual(invalid.status_code, 400)
        self.assertIn("valid zip", invalid.json()["detail"])
        self.assertEqual(self.client.post("/sdk/support/other", content=b"zip").status_code, 400)


if __name__ == "__main__":
    unittest.main()
