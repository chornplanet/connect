import sys
import unittest
from io import BytesIO
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "image-processing"))
from build_webp import Variant, asset_key, build_variants


class StoredAsset:
    def __init__(self, content, content_type):
        self.content = content
        self.content_type = content_type

    def usable(self, content_type):
        return bool(self.content) and self.content_type == content_type


class Storage:
    def __init__(self):
        self.objects = {}
        self.source = None

    async def head(self, key):
        return self.objects.get(key)

    async def read_source(self, key):
        if self.source is None:
            raise ValueError("Missing source")
        return self.source

    async def put_if_missing(self, variant, encoded):
        if variant.key in self.objects:
            raise AssertionError("The builder tried to overwrite an existing object")
        self.objects[variant.key] = StoredAsset(encoded, variant.content_type)
        return "generated"


class BuildWebpTest(unittest.IsolatedAsyncioTestCase):
    async def test_generation_skip_and_resume(self):
        storage = Storage()
        mobile = Variant("mobile", "mobile.webp", 20, 20, 80)
        graph = Variant("open_graph", "graph.png", 30, 30, 80)
        variants = [mobile, graph]
        first = await build_variants(storage, "source.png", variants)
        self.assertEqual([item["status"] for item in first], ["failed", "failed"])
        with BytesIO() as file, Image.new("RGBA", (80, 40), (128, 0, 0, 128)) as source:
            source.save(file, "PNG")
            storage.source = file.getvalue()

        second = await build_variants(storage, "source.png", variants)
        self.assertEqual([item["status"] for item in second], ["generated", "generated"])
        for variant, size, fmt in [(mobile, (20, 10), "WEBP"), (graph, (30, 15), "PNG")]:
            with Image.open(BytesIO(storage.objects[variant.key].content)) as image:
                self.assertEqual((image.format, image.size, image.mode), (fmt, size, "RGBA"))

        storage.source = None
        storage.objects[graph.key] = StoredAsset(b"", "image/png")
        third = await build_variants(storage, "source.png", variants)
        self.assertEqual([item["status"] for item in third], ["existing", "failed"])

    def test_paths_cannot_escape_trailer_directory(self):
        directory = "drama/life-story-2569/test-trailer"
        for path in ("../image.webp", "sub/../image.webp", "sub/%2e%2e/image.webp"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                asset_key(f"/assets/{directory}/{path}", directory, ".webp")
