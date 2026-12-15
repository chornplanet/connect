import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import gateway from "../src/data-gateway";

const year = "/drama/life-story-2569";
const trailer = `${year}/after-the-rain`;
const overview = {
  id: "the-world-of-drama",
  data_path: { en: "/drama/the-world-of-drama/en.json", th: "/drama/the-world-of-drama/th.json" },
  years: [{
    id: "life-story-2569",
    data_path: { en: `${year}/en.json`, th: `${year}/th.json` },
    active_trailers: [{
      drama_trailer_id: "after-the-rain",
      data_path: {
        en: `${trailer}/en.json`, th: `${trailer}/th.json`, image: `${trailer}/image.json`,
        video: `${trailer}/video.json`, story: `${trailer}/story.txt`,
      },
    }],
  }],
};

const gatewayKey = "test-content-key";
const bucket = env.DRAMA_CONTENT_BUCKET!;

function request(path: string, method = "GET", key: string | null = gatewayKey) {
  return gateway.fetch(new Request(`https://data.test${path}`, {
    method,
    headers: key === null ? {} : { "x-api-key": key },
  }), {
    CONTENT_API_KEY: gatewayKey,
    CHORN_DATA: bucket,
    CONNECT_DRAMA: exports.DramaPublication,
  });
}

describe("Drama publication through the data gateway", () => {
  it("checks the data API key and leaves unrelated JSON reads working", async () => {
    await bucket.put("other/content.json", '{"content":"unrelated"}');
    expect((await request(`${year}/en.json`, "GET", null)).status).toBe(401);
    expect((await request(`${year}/en.json`, "GET", "wrong-key")).status).toBe(401);
    expect(await (await request("/other/content.json")).json()).toEqual({ content: "unrelated" });
    expect((await request("/other/content.txt")).status).toBe(400);
    expect((await request("/other/missing.json")).status).toBe(404);
  });

  it("forwards published annual documents and trailer JSON to the private entrypoint", async () => {
    await bucket.put("drama/overview.json", JSON.stringify(overview));
    const paths = [
      ...Object.values(overview.years[0].data_path),
      `${trailer}/en.json`, `${trailer}/th.json`, `${trailer}/image.json`, `${trailer}/video.json`,
    ];
    for (const path of paths) {
      const text = `${JSON.stringify({ path }, null, 2)}\n`;
      await bucket.put(path.slice(1), text);
      const response = await request(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(response.headers.get("x-content-source")).toBe("cloudflare-r2");
      expect(await response.text()).toBe(text);
    }

    const head = await request(`${year}/en.json`, "HEAD");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect((await request(`${year}/en.json`, "POST")).status).toBe(405);
    expect((await exports.default.fetch(`https://connect.test${year}/en.json`)).status).toBe(404);
  });

  it("cannot read drafts, removed objects, or paths outside the publication shape", async () => {
    await bucket.put("drama/overview.json", JSON.stringify(overview));
    const unlisted = `${year}/draft/en.json`;
    await bucket.put(unlisted.slice(1), "{}");
    await bucket.put(`${trailer.slice(1)}/story.txt`, "story");
    await bucket.put(`${trailer.slice(1)}/th.json`, "{}", { customMetadata: { deleted_at: "2026-12-15" } });
    for (const path of [unlisted, `${trailer}/story.txt`, `${trailer}/th.json`, `${year}/image.json`]) {
      expect((await request(path)).status).toBe(404);
    }
  });

  it("fails closed when the publication overview is invalid", async () => {
    await bucket.put("drama/overview.json", '{"id":"the-world-of-drama","years":[{}]}');
    await bucket.put(`${year.slice(1)}/en.json`, "{}");
    expect((await request(`${year}/en.json`)).status).toBe(503);
  });
});
