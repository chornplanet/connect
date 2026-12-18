import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { uploadBatch } from "../scripts/stage-drama-webp.mjs";

function fakeAssets() {
  const objects = new Map();
  return {
    objects,
    async put(key, body, { httpMetadata }) {
      const bytes = Buffer.from(await body.arrayBuffer());
      const object = {
        key,
        size: bytes.length,
        etag: createHash("md5").update(bytes).digest("hex"),
        httpMetadata,
        customMetadata: {},
      };
      objects.set(key, object);
      return object;
    },
    async head(key) {
      return objects.get(key) ?? null;
    },
  };
}

test("uploads staged images even when the intro video is missing locally", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "stage-drama-webp-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const imageKey = "drama/life-story-2569/test-trailer/square/mobile/s.default.webp";
  const videoKey = "drama/life-story-2569/test-trailer/video/short.intro.mp4";
  await mkdir(dirname(join(root, imageKey)), { recursive: true });
  await writeFile(join(root, imageKey), "webp");
  const assets = fakeAssets();
  const totals = { uploaded: 0, failed: 0 };
  await uploadBatch(assets, root, [
    { key: imageKey, contentType: "image/webp" },
    { key: videoKey, contentType: "video/mp4" },
  ], totals);
  assert.deepEqual(totals, { uploaded: 1, failed: 1 });
  assert.deepEqual([...assets.objects.keys()], [imageKey]);
  assert.equal(assets.objects.get(imageKey).httpMetadata.contentType, "image/webp");
});

test("uploads a valid intro video with its MP4 header", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "stage-drama-webp-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const videoKey = "drama/life-story-2569/test-trailer/video/short.intro.mp4";
  await mkdir(dirname(join(root, videoKey)), { recursive: true });
  await writeFile(join(root, videoKey), Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]));
  const assets = fakeAssets();
  const totals = { uploaded: 0, failed: 0 };
  await uploadBatch(assets, root, [{ key: videoKey, contentType: "video/mp4" }], totals);
  assert.deepEqual(totals, { uploaded: 1, failed: 0 });
  assert.deepEqual([...assets.objects.keys()], [videoKey]);
  assert.equal(assets.objects.get(videoKey).httpMetadata.contentType, "video/mp4");
});
