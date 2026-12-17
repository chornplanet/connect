import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { dramaImageEntries, dramaImageManifest, type DramaImageManifest } from "../src/lib/drama-media";
import { contentPayload, createContentParent } from "./drama-content-helpers";
import { api, jsonBody } from "./helpers";

it("verifies manually uploaded variants, persists partial progress, and serializes a retry", async () => {
  const id = "webp-retry";
  const directory = `drama/life-story-2569/${id}`;
  const imageKey = `${directory}/image.json`;
  const data = env.DRAMA_CONTENT_BUCKET!;
  const assets = env.DRAMA_ASSET_BUCKET!;
  const post = { method: "POST" };
  const endpoint = "/v1/build_webp/start";
  const start = async () => {
    const response = await api(endpoint, post);
    expect(response.status).toBe(200);
    return (await response.json<{ data: { eligible: number; results: Array<{ status: string }> } }>()).data;
  };
  const byId = (slug: string) => `/v1/drama/trailers/${slug}`;
  const registerThai = () => api("/v1/drama/contents/th", jsonBody(contentPayload(id)));
  const read = async () => (await data.get(imageKey))!.json<DramaImageManifest>();
  const setEligible = (slug: string) => env.DB.prepare("UPDATE drama_trailers SET is_base_png = 1 WHERE drama_trailer_id = ?")
    .bind(slug).run();

  expect((await api(endpoint, post, null)).status).toBe(401);
  expect((await createContentParent(id)).status).toBe(201);
  expect((await createContentParent("webp-deleted")).status).toBe(201);
  expect((await createContentParent("webp-not-ready")).status).toBe(201);
  expect((await api(byId("webp-deleted"), { method: "DELETE", headers: { "If-Match": '"1"' } })).status).toBe(200);
  await setEligible("webp-deleted");
  expect(await start()).toMatchObject({ eligible: 0, results: [] });
  await setEligible(id);
  expect((await registerThai()).status).toBe(201);

  const manifest = await read();
  const existing = manifest.image.square[0].mobile.src.slice("/assets/".length);
  const original = await assets.put(existing, "existing WebP", { httpMetadata: { contentType: "image/webp" } });

  expect(await start()).toMatchObject({
    eligible: 1, completed: 0, pending_upload: 1, failed: 0,
    results: [{ drama_trailer_id: id, status: "pending_upload", existing: 1, missing: 36, failed: 0, is_created_webp_open_graph: false }],
  });
  const partial = await read();
  expect(partial.image.square[0].mobile.is_generated).toBe(true);
  expect(partial.image.desktop[0].open_graph.is_generated).toBeUndefined();
  expect(await assets.head(existing)).toMatchObject({ version: original.version });

  // A normal content write must preserve the verified flags.
  expect((await api("/v1/drama/contents/en", jsonBody(contentPayload(id, "en")))).status).toBe(201);
  expect(await read()).toEqual(partial);

  expect(await assets.head(manifest.image.desktop[0].open_graph.src.slice("/assets/".length))).toBeNull();
  for (const { variants } of dramaImageEntries(manifest)) {
    for (const { name, variant } of variants) {
      const key = variant.src.slice("/assets/".length);
      if (key !== existing) {
        await assets.put(key, "manually uploaded variant", {
          httpMetadata: { contentType: name === "open_graph" ? "image/png" : "image/webp" },
        });
      }
    }
  }
  const [first, second] = await Promise.all([start(), start()]);
  const results = [...first.results, ...second.results];
  expect(results.filter(({ status }) => status === "completed")).toEqual([
    expect.objectContaining({ existing: 37, missing: 0, failed: 0, is_created_webp_open_graph: true }),
  ]);
  for (const { variants } of dramaImageEntries(await read())) {
    expect(variants.every(({ variant }) => variant.is_generated)).toBe(true);
  }
  expect(await (await api(byId(id))).json()).toMatchObject({
    data: { drama_trailer: { is_base_png: true, is_created_webp_open_graph: true }, meta: { version: 1 } },
  });
  expect(await start()).toMatchObject({ eligible: 0, results: [] });
});

it("rejects regenerate in canonical manifests without requiring generation markers", () => {
  expect(dramaImageManifest.shape.image.shape.square.element.shape.mobile.safeParse({
    src: "image.webp", alt: "", width: 1, height: 1, quality: 80, regenerate: false,
  }).success).toBe(false);
});
