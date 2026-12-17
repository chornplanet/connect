# /// script
# requires-python = ">=3.14,<3.15"
# dependencies = ["boto3==1.45.2", "pillow==12.2.0"]
# ///
"""One-off R2 normalization for the six reviewed 2569 trailers."""

import argparse
import hashlib
import json
import os
import re
import sys
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "image-processing"))
from build_webp import GROUP_SIZES, MAX_MANIFEST_BYTES, MAX_SOURCE_BYTES, image_jobs

TRAILERS = (
    "after-the-rain", "every-step-still-matters", "for-the-one-who-waits",
    "the-day-no-one-sees-us", "the-missing-sky", "classroom-behind-the-screen",
)
PREFIX = "drama/life-story-2569/"
CLASSROOM = f"{PREFIX}{TRAILERS[-1]}/square/"
METADATA_FIELDS = (
    "ContentType", "CacheControl", "ContentDisposition", "ContentEncoding",
    "ContentLanguage", "Metadata", "StorageClass", "Expires",
)


@dataclass(frozen=True)
class Snapshot:
    body: bytes
    etag: str
    metadata: dict


def read_object(s3, bucket, key, max_bytes, *, optional=False):
    try:
        obj = s3.get_object(Bucket=bucket, Key=key)
    except ClientError as error:
        if optional and error.response["ResponseMetadata"]["HTTPStatusCode"] == 404:
            return None
        raise
    with obj["Body"] as body:
        if not 0 < obj["ContentLength"] <= max_bytes or obj.get("Metadata", {}).get("deleted_at"):
            raise ValueError(f"Empty, deleted, or oversized object: {key}")
        content = body.read(max_bytes + 1)
        if len(content) != obj["ContentLength"]:
            raise ValueError(f"Incomplete download: {key}")
    return Snapshot(content, obj["ETag"], {field: obj[field] for field in METADATA_FIELDS if field in obj})


def backup(directory, bucket, key, snapshot):
    path = directory / bucket / key
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(snapshot.body)
    path.with_name(path.name + ".metadata.json").write_text(json.dumps({
        "etag": snapshot.etag,
        "sha256": hashlib.sha256(snapshot.body).hexdigest(),
        **snapshot.metadata,
    }, default=str) + "\n")


def has_regenerate(value):
    if isinstance(value, dict):
        return "regenerate" in value or any(map(has_regenerate, value.values()))
    if isinstance(value, list):
        return any(map(has_regenerate, value))
    return False


def verified_target(s3, bucket, variant):
    try:
        obj = s3.head_object(Bucket=bucket, Key=variant.key)
    except ClientError as error:
        if error.response["ResponseMetadata"]["HTTPStatusCode"] == 404:
            return False
        raise
    if (obj["ContentLength"] <= 0 or obj.get("ContentType") != variant.content_type
            or obj.get("Metadata", {}).get("deleted_at")):
        raise ValueError(f"Invalid variant object: {variant.key}")
    return True


def normalize(s3, data_bucket, asset_bucket, directory, trailer, snapshots):
    image_key = f"{directory}/image.json"
    video_key = f"{directory}/video.json"
    for key in (image_key, video_key):
        snapshots[key] = read_object(s3, data_bucket, key, MAX_MANIFEST_BYTES)

    video = json.loads(snapshots[video_key].body)
    if video["drama_trailer_id"] != trailer or has_regenerate(video):
        raise ValueError(f"Unexpected video manifest: {video_key}")
    image = json.loads(snapshots[image_key].body)
    targets = set()
    verified = 0
    for group, size in GROUP_SIZES.items():
        for index in range(size):
            source, variants = image_jobs(image, trailer, directory, group, index)
            if trailer == TRAILERS[-1] and group == "square" and source != f"{CLASSROOM}s.default.png":
                raise ValueError("Classroom manifest does not reference the reviewed square path")
            for variant in variants:
                if variant.key in targets:
                    raise ValueError(f"Duplicate variant key: {variant.key}")
                targets.add(variant.key)
                record = image["image"][group][index][variant.name]
                record.pop("regenerate", None)
                if verified_target(s3, asset_bucket, variant):
                    record["is_generated"] = True
                    verified += 1
                else:
                    record.pop("is_generated", None)
    if has_regenerate(image) or (trailer in TRAILERS[:4] and verified != 37):
        raise ValueError(f"Unexpected legacy fields or incomplete outputs: {image_key}")
    print(f"{trailer}: {verified}/37 variants verified")
    if image != json.loads(snapshots[image_key].body):
        return (json.dumps(image, ensure_ascii=False, indent=2) + "\n").encode()
    return None


def run(s3, data_bucket, asset_bucket, backup_dir):
    snapshots, changes = {}, {}
    for trailer in TRAILERS:
        directory = PREFIX + trailer
        body = normalize(s3, data_bucket, asset_bucket, directory, trailer, snapshots)
        if body is not None:
            changes[f"{directory}/image.json"] = body

    old_key, new_key = f"{CLASSROOM}s.square.png", f"{CLASSROOM}s.default.png"
    old = read_object(s3, asset_bucket, old_key, MAX_SOURCE_BYTES, optional=True)
    new = read_object(s3, asset_bucket, new_key, MAX_SOURCE_BYTES, optional=True)
    source = old or new
    if source is None or source.metadata.get("ContentType") != "image/png":
        raise ValueError("The reviewed Classroom square PNG is unavailable")
    with Image.open(BytesIO(source.body), formats=["PNG"]) as png:
        png.verify()
    if new and (new.body != source.body or new.metadata.get("ContentType") != "image/png"):
        raise ValueError("The existing Classroom destination differs; refusing to overwrite it")
    print(f"Classroom square PNG: {'copy and verify' if new is None else 'destination verified'}, "
          f"{'remove legacy key after verification' if old else 'legacy key already absent'}")
    print(f"{len(changes)} image manifest(s) to rewrite; all six video manifests already canonical.")
    if backup_dir is None:
        return

    os.umask(0o077)
    backup_dir.mkdir(mode=0o700)
    for key, snapshot in snapshots.items():
        backup(backup_dir, data_bucket, key, snapshot)
    for key, snapshot in ((old_key, old), (new_key, new)):
        if snapshot:
            backup(backup_dir, asset_bucket, key, snapshot)

    if new is None:
        s3.put_object(Bucket=asset_bucket, Key=new_key, Body=source.body, IfNoneMatch="*", **source.metadata)
    saved = read_object(s3, asset_bucket, new_key, MAX_SOURCE_BYTES)
    if saved.body != source.body or saved.metadata.get("ContentType") != "image/png":
        raise ValueError("Classroom PNG copy verification failed")

    for key, body in changes.items():
        before = snapshots[key]
        s3.put_object(Bucket=data_bucket, Key=key, Body=body, IfMatch=before.etag, **before.metadata)
        if read_object(s3, data_bucket, key, MAX_MANIFEST_BYTES).body != body:
            raise ValueError(f"Manifest read-back differs: {key}")

    if old:
        current = read_object(s3, asset_bucket, old_key, MAX_SOURCE_BYTES)
        if current.etag != old.etag or current.body != old.body:
            raise ValueError("The Classroom legacy PNG changed during cleanup")
        # Keep asset uploads paused: R2's S3 DeleteObject has no documented compare-and-delete.
        s3.delete_object(Bucket=asset_bucket, Key=old_key)
        if read_object(s3, asset_bucket, old_key, MAX_SOURCE_BYTES, optional=True) is not None:
            raise ValueError("The Classroom legacy key still exists")
    print("Cleanup verified.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--apply", action="store_true")
    parser.add_argument("--backup-dir", type=Path, help="New private directory required for --apply")
    args = parser.parse_args()
    if args.apply != (args.backup_dir is not None):
        parser.error("--backup-dir is required with --apply and unavailable with --dry-run")
    if args.backup_dir is not None:
        args.backup_dir = args.backup_dir.resolve()
        if any((path / ".git").exists() for path in (args.backup_dir, *args.backup_dir.parents)):
            parser.error("--backup-dir must be outside Git checkouts")
    account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
    data_bucket, asset_bucket = os.environ["R2_DATA_BUCKET"], os.environ["R2_ASSET_BUCKET"]
    if not re.fullmatch(r"[a-f0-9]{32}", account):
        parser.error("Expected a Cloudflare account ID")
    if data_bucket == asset_bucket or not all(re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", name)
                                                for name in (data_bucket, asset_bucket)):
        parser.error("Expected distinct data and asset bucket names")
    s3 = boto3.client("s3", endpoint_url=f"https://{account}.r2.cloudflarestorage.com", region_name="auto",
                      config=Config(request_checksum_calculation="when_required",
                                    response_checksum_validation="when_required"))
    run(s3, data_bucket, asset_bucket, args.backup_dir)


if __name__ == "__main__":
    main()
