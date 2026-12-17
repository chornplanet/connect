import sys
import unittest
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "image-processing"))
from build_webp import Variant, asset_key, source_path, stage_variants


class BuildWebpTest(unittest.TestCase):
    def test_stages_only_images_at_their_r2_keys_without_overwriting(self):
        directory = "drama/life-story-2569/test-trailer"
        mobile = Variant("mobile", f"{directory}/desktop/mobile/d.default.webp", 20, 20, 80)
        graph = Variant("open_graph", f"{directory}/desktop/open_graph/d.default.png", 30, 30, 80)
        variants = [mobile, graph]
        with BytesIO() as file, Image.new("RGBA", (80, 40), (128, 0, 0, 128)) as source:
            source.save(file, "PNG")
            png = file.getvalue()

        with TemporaryDirectory() as staging:
            root = Path(staging)
            self.assertEqual([r["status"] for r in stage_variants(root, png, variants)], ["staged", "staged"])
            files = {item.relative_to(root).as_posix() for item in root.rglob("*") if item.is_file()}
            self.assertEqual(files, {mobile.key, graph.key})
            for variant, size, fmt in [(mobile, (20, 10), "WEBP"), (graph, (30, 15), "PNG")]:
                with Image.open(root / variant.key) as image:
                    self.assertEqual((image.format, image.size, image.mode), (fmt, size, "RGBA"))

            self.assertEqual([r["status"] for r in stage_variants(root, png, variants)],
                             ["already_staged", "already_staged"])
            invalid = b"existing invalid payload"
            (root / graph.key).write_bytes(invalid)
            self.assertEqual([r["status"] for r in stage_variants(root, png, variants)], ["already_staged", "failed"])
            self.assertEqual((root / graph.key).read_bytes(), invalid)

    def test_paths_cannot_escape_trailer_directory(self):
        directory = "drama/life-story-2569/test-trailer"
        for path in ("../image.webp", "sub/../image.webp", "sub/%2e%2e/image.webp"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                asset_key(f"/assets/{directory}/{path}", directory, ".webp")

    def test_uses_existing_drive_layout_for_2569_and_preserves_the_r2_key(self):
        with TemporaryDirectory() as staging:
            root = Path(staging)
            directory = "drama/life-story-2569/classroom-behind-the-screen"
            key = f"{directory}/square/s.default.png"
            legacy = root / "drama/classroom-behind-the-screen/square/s.square.png"
            legacy.parent.mkdir(parents=True)
            legacy.touch()
            self.assertEqual(source_path(root, directory, key), legacy)
            canonical = root / key
            canonical.parent.mkdir(parents=True)
            canonical.touch()
            self.assertEqual(source_path(root, directory, key), canonical)
