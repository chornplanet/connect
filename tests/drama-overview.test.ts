import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { regenerateDramaOverview } from "../src/services/drama-overview.service";
import { createContentParent } from "./drama-content-helpers";
import { api } from "./helpers";

const endpoint = "/v1/drama/overview";
const key = "drama/overview.json";
const hub = {
  id: "the-world-of-drama",
  data_path: { th: "/drama/the-world-of-drama/th.json", en: "/drama/the-world-of-drama/en.json" },
};
const post = { method: "POST" };

describe("Drama overview regeneration", () => {
  it("requires bearer authentication before writing to R2", async () => {
    const bucket = env.DRAMA_CONTENT_BUCKET!;
    const before = await bucket.head(key);
    expect((await api(endpoint, post, null)).status).toBe(401);
    expect((await bucket.head(key))?.version).toBe(before?.version);
  });

  it("creates the requested 2026 document and replaces it as years and readiness change", async () => {
    const bucket = env.DRAMA_CONTENT_BUCKET!;
    const activeIds = ["every-step-still-matters", "after-the-rain", "for-the-one-who-waits", "the-day-no-one-sees-us"];
    for (const id of [...activeIds, "missing-cdn", "missing-image", "missing-video", "deleted"]) {
      expect((await createContentParent(id)).status).toBe(201);
    }
    await env.DB.prepare(`UPDATE drama_trailers SET
      is_cdn_data = drama_trailer_id <> 'missing-cdn',
      is_asset_image = drama_trailer_id <> 'missing-image',
      is_asset_video = drama_trailer_id <> 'missing-video'`).run();
    await env.DB.prepare(`UPDATE drama_trailers SET deleted_at = '2026-12-15T00:00:00Z'
      WHERE drama_trailer_id = 'deleted'`).run();

    const document = {
      ...hub,
      years: [{
        id: "life-story-2569",
        data_path: { th: "/drama/life-story-2569/th.json", en: "/drama/life-story-2569/en.json" },
        active_trailers: activeIds.map((drama_trailer_id) => {
          const prefix = `/drama/life-story-2569/${drama_trailer_id}`;
          return {
            drama_trailer_id,
            data_path: {
              th: `${prefix}/th.json`, en: `${prefix}/en.json`, story: `${prefix}/story.txt`,
              image: `${prefix}/image.json`, video: `${prefix}/video.json`,
            },
          };
        }),
      }],
    };
    const response = await api(endpoint, post);
    expect(response.status).toBe(200);
    const saved = await bucket.get(key);
    expect(saved?.httpMetadata?.contentType).toBe("application/json; charset=utf-8");
    expect(await saved?.text()).toBe(`${JSON.stringify(document, null, 2)}\n`);
    expect(await response.json()).toEqual({ data: { document, meta: { object_key: key, etag: saved?.etag } } });
    const published = async () => (await env.DB.prepare(`SELECT drama_trailer_id FROM drama_trailers
      WHERE is_published = 1 ORDER BY id`).all()).results.map(({ drama_trailer_id }) => drama_trailer_id);
    expect(await published()).toEqual(activeIds);
    await env.DB.prepare("UPDATE drama_trailers SET is_cdn_data = 0 WHERE year = 2026").run();
    for (const id of ["next-year", "deleted-only-year"]) {
      expect((await createContentParent(id)).status).toBe(201);
    }
    await env.DB.prepare("UPDATE drama_trailers SET year = 2027 WHERE drama_trailer_id = 'next-year'").run();
    await env.DB.prepare(`UPDATE drama_trailers SET year = 2025, deleted_at = '2026-12-15T00:00:00Z'
      WHERE drama_trailer_id = 'deleted-only-year'`).run();
    expect((await api(endpoint, post)).status).toBe(200);
    expect(await published()).toEqual([]);
    expect(await (await bucket.get(key))?.json()).toEqual({
      ...hub,
      years: [2570, 2569].map((year) => ({
        id: `life-story-${year}`,
        data_path: { th: `/drama/life-story-${year}/th.json`, en: `/drama/life-story-${year}/en.json` },
        active_trailers: [],
      })),
    });
  });

  it("rejects a write if the object was created or replaced after the initial read", async () => {
    const bucket = env.DRAMA_CONTENT_BUCKET!;
    await bucket.delete(key);
    const put: Pick<R2Bucket, "put">["put"] = async (key, value, options) => {
      await bucket.put(key, "concurrent write");
      return bucket.put(key, value, options);
    };
    for (const existing of [false, true]) {
      if (existing) await bucket.put(key, "previous write");
      await expect(regenerateDramaOverview({
        DB: env.DB,
        DRAMA_CONTENT_BUCKET: { head: (key) => bucket.head(key), put },
      })).rejects.toMatchObject({ status: 409, code: "ETAG_CONFLICT" });
      expect(await (await bucket.get(key))?.text()).toBe("concurrent write");
    }
  });
});
