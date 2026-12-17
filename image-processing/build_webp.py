"""Private Worker that builds missing variants from a Connect R2 manifest."""

import json
import re
import sys
from dataclasses import dataclass
from io import BytesIO
from urllib.parse import urlsplit

from PIL import Image

if sys.platform == "emscripten":
    from js import Headers, Object, Uint8Array
    from pyodide.ffi import to_js
    from workers import Response, WorkerEntrypoint
else:
    # The encoder and manifest reader are also used by native Python tests and tooling.
    WorkerEntrypoint = object

MAX_SOURCE_BYTES = 12 * 1024 * 1024
MAX_SOURCE_PIXELS = 6_000_000
MAX_TARGET_PIXELS = 4_000_000
MAX_MANIFEST_BYTES = 512 * 1024
GROUP_SIZES = {"square": 1, "desktop": 1, "verticals": 10}
WEBP_NAMES = ("mobile", "thumbnail", "desktop")
ASSET_SUFFIX = re.compile(r"(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+")


@dataclass(frozen=True)
class Variant:
    name: str
    key: str
    width: int
    height: int
    quality: int

    @property
    def content_type(self):
        return "image/png" if self.name == "open_graph" else "image/webp"


def asset_key(src, directory, extension):
    prefix = f"/assets/{directory}/"
    if (
        not isinstance(src, str)
        or not src.startswith(prefix)
        or not ASSET_SUFFIX.fullmatch(src.removeprefix(prefix))
        or not src.endswith(extension)
    ):
        raise ValueError("Invalid manifest asset path")
    return src.removeprefix("/assets/")


def image_jobs(manifest, trailer_id, directory, group, index):
    if manifest["drama_trailer_id"] != trailer_id:
        raise ValueError("Manifest identity does not match")
    images = manifest["image"][group]
    if len(images) != GROUP_SIZES[group]:
        raise ValueError("Invalid manifest image count")
    image = images[index]
    source = asset_key(image["src"], directory, ".png")
    variants = []
    names = (*WEBP_NAMES, "open_graph") if group == "desktop" else WEBP_NAMES
    seen = {source}
    for name in names:
        variant = image[name]
        width, height, quality = (variant[field] for field in ("width", "height", "quality"))
        if (
            any(type(value) is not int for value in (width, height, quality))
            or not (1 <= width <= 4096 and 1 <= height <= 4096)
            or width * height > MAX_TARGET_PIXELS
            or not 1 <= quality <= 100
        ):
            raise ValueError("Invalid variant dimensions or quality")
        extension = ".png" if name == "open_graph" else ".webp"
        key = asset_key(variant["src"], directory, extension)
        if key in seen:
            raise ValueError("Duplicate asset path")
        seen.add(key)
        variants.append(Variant(name, key, width, height, quality))
    return source, variants


def fit_dimensions(source_width, source_height, max_width, max_height):
    scale = min(max_width / source_width, max_height / source_height)
    return max(1, round(source_width * scale)), max(1, round(source_height * scale))


def encode_variant(image, variant):
    size = fit_dimensions(image.width, image.height, variant.width, variant.height)
    with BytesIO() as output, image.resize(size, Image.Resampling.LANCZOS) as resized:
        if variant.name == "open_graph":
            resized.save(output, "PNG", optimize=True)
        else:
            resized.save(output, "WEBP", quality=variant.quality, method=6)
        return output.getvalue()


async def build_variants(storage, source_key, variants):
    results = {}
    missing = []
    for variant in variants:
        existing = await storage.head(variant.key)
        if existing is None:
            missing.append(variant)
        else:
            results[variant.name] = "existing" if existing.usable(variant.content_type) else "failed"

    if missing:
        try:
            source = await storage.read_source(source_key)
            with Image.open(BytesIO(source), formats=["PNG"]) as original:
                if original.width * original.height > MAX_SOURCE_PIXELS:
                    raise ValueError("Source PNG exceeds the pixel limit")
                mode = "RGBA" if "A" in original.getbands() or "transparency" in original.info else "RGB"
                with original.convert(mode) as image:
                    for variant in missing:
                        try:
                            encoded = encode_variant(image, variant)
                            results[variant.name] = await storage.put_if_missing(variant, encoded)
                        except (OSError, ValueError):
                            results[variant.name] = "failed"
        except (OSError, ValueError, Image.DecompressionBombError):
            pass
    return [{"name": variant.name, "status": results.get(variant.name, "failed")} for variant in variants]


@dataclass(frozen=True)
class Asset:
    size: int
    content_type: str | None
    deleted: bool
    version: str

    def usable(self, content_type):
        return self.size > 0 and not self.deleted and self.content_type == content_type


class AssetStorage:
    def __init__(self, bucket):
        self.bucket = bucket

    async def head(self, key):
        obj = await self.bucket.head(key)
        if obj is None:
            return None
        return Asset(obj.size, getattr(obj.httpMetadata, "contentType", None),
                     bool(getattr(obj.customMetadata, "deleted_at", None)), obj.version)

    async def read_source(self, key):
        obj = await self.bucket.get(key)
        if obj is None:
            raise ValueError("Source PNG is missing")
        if not 0 < obj.size <= MAX_SOURCE_BYTES or getattr(obj.customMetadata, "deleted_at", None):
            await obj.body.cancel()
            raise ValueError("Source PNG is empty, deleted, or too large")
        return Uint8Array.new(await obj.arrayBuffer()).to_py().tobytes()

    async def put_if_missing(self, variant, encoded):
        condition = Headers.new()
        condition.set("If-None-Match", "*")
        options = to_js(
            {"onlyIf": condition, "httpMetadata": {"contentType": variant.content_type}},
            dict_converter=Object.fromEntries,
        )
        saved = await self.bucket.put(variant.key, to_js(encoded), options)
        verified = await self.head(variant.key)
        if verified is None or not verified.usable(variant.content_type):
            return "failed"
        if saved is None:
            return "existing"
        return "generated" if verified.version == saved.version and verified.size == len(encoded) else "failed"


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        if request.method != "POST" or urlsplit(request.url).path != "/build":
            return Response.json({"code": "NOT_FOUND"}, status=404)

        try:
            payload = await request.json()
            trailer_id = payload["drama_trailer_id"]
            key = payload["manifest_key"]
            etag = payload["etag"]
            group = payload["group"]
            index = payload["index"]
            if (
                not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", trailer_id)
                or not re.fullmatch(rf"drama/life-story-[0-9]+/{trailer_id}/image\.json", key)
                or not isinstance(etag, str)
                or group not in GROUP_SIZES
                or type(index) is not int
                or not 0 <= index < GROUP_SIZES[group]
            ):
                raise ValueError("Invalid build request")
        except (KeyError, TypeError, ValueError):
            return Response.json({"code": "INVALID_BUILD_REQUEST"}, status=400)

        obj = await self.env.DRAMA_CONTENT_BUCKET.get(key)
        if obj is None:
            return Response.json({"code": "IMAGE_MANIFEST_MISSING"}, status=404)
        if obj.etag != etag or obj.size > MAX_MANIFEST_BYTES or getattr(obj.customMetadata, "deleted_at", None):
            await obj.body.cancel()
            return Response.json({"code": "IMAGE_MANIFEST_CHANGED"}, status=409)

        try:
            manifest = json.loads(await obj.text())
            source, variants = image_jobs(manifest, trailer_id, key.rsplit("/", 1)[0], group, index)
        except (KeyError, TypeError, ValueError, IndexError):
            return Response.json({"code": "IMAGE_MANIFEST_INVALID"}, status=400)

        results = await build_variants(AssetStorage(self.env.DRAMA_ASSET_BUCKET), source, variants)
        return Response.json({"results": results})
