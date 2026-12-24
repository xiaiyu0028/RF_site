import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import download_images


class ImagePathTest(unittest.TestCase):
    def test_accepts_game_paths_only(self):
        self.assertTrue(download_images.is_image_path("/images/actor/head/avatarTW04.png"))
        for path in ("images/a.png", "/images/../../a.png", "/images/a/..\\b.png", "/images/C:/a.png", "/audio/a.mp3", "/images/a.svg"):
            self.assertFalse(download_images.is_image_path(path), path)

    def test_collects_from_json_and_jsonl(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "cal_power").mkdir()
            (root / "cal_power/unique_actors.json").write_text(json.dumps([{"a": "/images/seal/a.png"}]), encoding="utf-8")
            (root / "cal_power/actors.jsonl").write_text('["6", {"b": ["/images/seal/b.png"]}]\n\n', encoding="utf-8")
            self.assertEqual(download_images.referenced_images(root), {"/images/seal/a.png", "/images/seal/b.png"})

    def test_derives_every_image_of_an_outfit(self):
        derived = download_images.derived_images(["/images/actor/gif/tachieTW03B.gif", "/images/seal/a.png"])
        self.assertEqual(derived, {
            "/images/actor/head/avatarTW03B.png",
            "/images/actor/half/bustTW03B.png",
            "/images/actor/half_full/TW03B.png",
            "/images/actor/gif/tachieTW03B.gif",
            "/images/actor/piece/esotericaTW03B.png",
        })


class FetchTest(unittest.TestCase):
    def test_failed_conversion_leaves_no_original(self):
        response = Mock(status_code=200, headers={"Content-Type": "image/png"}, content=b"broken")
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(download_images, "ASSET_DIR", Path(directory)),
            patch.object(download_images.convert_images, "convert", side_effect=ValueError),
        ):
            with self.assertRaises(ValueError):
                download_images.fetch(Mock(get=Mock(return_value=response)), "/images/seal/a.png")
            self.assertEqual([p for p in Path(directory).rglob("*") if p.is_file()], [])

    def test_missing_image_is_not_an_error(self):
        self.assertFalse(download_images.fetch(Mock(get=Mock(return_value=Mock(status_code=404))), "/images/seal/a.png"))


if __name__ == "__main__":
    unittest.main()
