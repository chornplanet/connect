import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { buildDramaMedia, dramaImageEntries } from "../src/lib/drama-media";
import { contentPayload, createContentParent } from "./drama-content-helpers";
import { api, jsonBody } from "./helpers";

it("verifies image variants and video independently and clears readiness on missing files or replacement", async () => {
  const id = "asset-readiness-test";
  const directory = `drama/life-story-2569/${id}`;
  const item = `/v1/drama/trailers/${id}`;
  const refresh = () => api(`${item}/asset-readiness`, { method: "POST" });
  const assetBucket = env.DRAMA_ASSET_BUCKET!;
  const contentBucket = env.DRAMA_CONTENT_BUCKET!;
  expect((await createContentParent(id)).status).toBe(201);
  expect(await (await refresh()).json()).toMatchObject({
    data: { is_asset_image: false, is_asset_video: false, image: { status: "manifest_missing" } },
  });
  expect((await api("/v1/drama/contents/th", jsonBody(contentPayload(id)))).status).toBe(201);
  const { image, video } = buildDramaMedia(id, directory);
  const videoKey = video.vdo.short[0].src.slice("/assets/".length);
  const socialKey = image.image.desktop[0].open_graph.src.slice("/assets/".length);
  await assetBucket.put(videoKey, "video", { httpMetadata: { contentType: "video/mp4" } });
  expect(await (await refresh()).json()).toMatchObject({
    data: { is_asset_image: false, is_asset_video: true, video: { status: "ready" } },
  });
  for (const { variants } of dramaImageEntries(image)) {
    for (const { variant } of variants) {
      const key = variant.src.slice("/assets/".length);
      if (key !== socialKey) await assetBucket.put(key, "image", { httpMetadata: { contentType: "image/webp" } });
    }
  }
  expect(await (await refresh()).json()).toMatchObject({
    data: { image: { status: "assets_missing", missing: [`/assets/${socialKey}`] } },
  });
  await assetBucket.put(socialKey, "social image", { httpMetadata: { contentType: "image/png" } });
  expect(await (await refresh()).json()).toMatchObject({ data: { is_asset_image: true, is_asset_video: true } });
  expect(await (await api(item)).json()).toMatchObject({ data: {
    drama_trailer: { is_asset_image: true, is_asset_video: true, is_published: false }, meta: { version: 1 },
  } });

  await contentBucket.put(`${directory}/image.json`, "{}");
  expect(await (await refresh()).json()).toMatchObject({ data: {
    is_asset_image: false, is_asset_video: true, image: { status: "manifest_invalid" },
  } });
  await assetBucket.delete(videoKey);
  expect(await (await refresh()).json()).toMatchObject({ data: { is_asset_image: false, is_asset_video: false } });
});
