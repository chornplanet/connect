import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { cleanTrailer } from "../scripts/clean-drama-drive.mjs";

test("previews and removes selected media while keeping sources, episode media and other trailers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clean-drama-drive-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const trailer = { drama_trailer_id: "completed-trailer", year: 2026 };
  const directory = join(root, "life-story-2569", trailer.drama_trailer_id);
  const other = join(root, "life-story-2569", "other-trailer");
  const targets = ["square/mobile/base.webp", "desktop/open_graph/nested/base.PNG", "video/short.MP4"];
  const preserved = ["square/base.png", "ep2/vdo/short.mp4", "ep2/desktop/base.webp", "story.txt"];
  for (const file of [...targets, ...preserved].map((name) => join(directory, name)).concat(join(other, "keep.webp"))) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "test");
  }
  await symlink(other, join(directory, "linked-trailer"), "dir");
  const files = async () => (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile()).map(({ parentPath, name }) => join(parentPath, name)).sort();
  const planned = { drama_trailer_id: trailer.drama_trailer_id, webp: 1, open_graph: 1, video: 1, directories: 5 };
  assert.deepEqual(await cleanTrailer(root, trailer, false), planned);
  assert.deepEqual(await files(), [...targets, ...preserved].map((name) => join(directory, name)).sort());
  assert.deepEqual(await cleanTrailer(root, trailer, true, async () => false),
    { ...planned, webp: 0, open_graph: 0, video: 0, directories: 0 });
  assert.deepEqual(await files(), [...targets, ...preserved].map((name) => join(directory, name)).sort());
  assert.deepEqual(await cleanTrailer(root, trailer, true), planned);
  assert.deepEqual(await files(), preserved.map((name) => join(directory, name)).sort());
  assert.deepEqual(await readdir(other), ["keep.webp"]);
  assert.deepEqual((await readdir(directory)).sort(), ["ep2", "linked-trailer", "square", "story.txt"]);
  assert.deepEqual(await cleanTrailer(root, trailer, true), { ...planned, webp: 0, open_graph: 0, video: 0, directories: 0 });
  await assert.rejects(cleanTrailer(root, { ...trailer, drama_trailer_id: "../other-trailer" }, true));
});
