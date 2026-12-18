import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { buildDramaMedia, dramaImageEntries, dramaImageManifest, type DramaImageManifest } from "../src/lib/drama-media";
import { cleanDramaBaseImages, verifyDramaWebp } from "../src/services/drama-webp.service";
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
  const start = async (slug?: string) => {
    const response = await api(slug === undefined ? endpoint : `${endpoint}/${slug}`, post);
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
  expect((await api(`${endpoint}/${id}`, post, null)).status).toBe(401);
  expect(await start("webp-not-ready")).toMatchObject({ eligible: 0, results: [] });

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
  const video = buildDramaMedia(id, directory).video.vdo.short[0].src.slice("/assets/".length);
  const base = manifest.image.square[0].src.slice("/assets/".length);
  await assets.put(base, "base PNG");
  expect(await start()).toMatchObject({
    pending_upload: 1,
    results: [{ status: "pending_upload", existing: 37, missing: 0, video_status: "missing" }],
  });
  expect(await data.head("drama/overview.json")).toBeNull();
  expect(await assets.head(base)).not.toBeNull();

  await assets.put(video, "uploaded video", { httpMetadata: { contentType: "video/mp4" } });
  const conflict = new Proxy(data, {
    get(bucket, property) {
      if (property === "put") {
        return (key: string, value: string, options: R2PutOptions) =>
          key === "drama/overview.json" ? Promise.resolve(null) : bucket.put(key, value, options);
      }
      const value = Reflect.get(bucket, property);
      return typeof value === "function" ? value.bind(bucket) : value;
    },
  });
  expect(await verifyDramaWebp({ ...env, DB: env.DB, DRAMA_ASSET_BUCKET: assets, DRAMA_CONTENT_BUCKET: conflict }, id))
    .toMatchObject({ status: "failed", video_status: "verified", error: { code: "ETAG_CONFLICT" } });
  expect(await assets.head(base)).not.toBeNull();
  expect((await read()).image.square[0].is_remove).toBeUndefined();

  const interruptedCleanup = new Proxy(assets, {
    get(bucket, property) {
      if (property === "delete") {
        return async () => { throw new Error("R2 deletion interrupted"); };
      }
      const value = Reflect.get(bucket, property);
      return typeof value === "function" ? value.bind(bucket) : value;
    },
  });
  expect(await verifyDramaWebp({ ...env, DB: env.DB, DRAMA_CONTENT_BUCKET: data, DRAMA_ASSET_BUCKET: interruptedCleanup }, id))
    .toMatchObject({ status: "failed", is_created_webp_open_graph: false, error: { code: "CLEAN_IMAGES_FAILED" } });
  expect(await (await data.get("drama/overview.json"))!.json()).toMatchObject({
    years: [{ active_trailers: [expect.objectContaining({ drama_trailer_id: id })] }],
  });
  expect((await read()).image.square[0].is_remove).toBe(true);
  expect(await assets.head(base)).not.toBeNull();

  const [first, second] = await Promise.all([start(id), start(id)]);
  const results = [...first.results, ...second.results];
  expect(results.filter(({ status }) => status === "completed")).toEqual([
    expect.objectContaining({
      existing: 37, missing: 0, failed: 0, video_status: "verified",
      removed_base_pngs: 1, is_created_webp_open_graph: true,
    }),
  ]);
  expect(await assets.head(base)).toBeNull();
  expect(await assets.head(video)).not.toBeNull();
  for (const { image, variants } of dramaImageEntries(await read())) {
    expect(image.is_remove).toBe(true);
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

it("queues a trailer without the base-ready flag and lets one runner finalize it after upload", async () => {
  const id = "webp-drive-job";
  const directory = `drama/life-story-2569/${id}`;
  const endpoint = "/v1/build_webp";
  const post = { method: "POST" };
  const start = () => api(`${endpoint}/start/${id}`, post);
  type Job = { drama_trailer_id: string; year: number; lease_id: string };
  const claim = async () => (await (await api(`${endpoint}/jobs/claim`, post)).json<{ data: Job | null }>()).data;
  const report = (lease_id: string, detail?: string) =>
    api(`${endpoint}/jobs/${id}/report`, jsonBody({ lease_id, detail }));

  expect((await createContentParent(id)).status).toBe(201);
  expect((await api("/v1/drama/contents/th", jsonBody(contentPayload(id)))).status).toBe(201);
  expect(await (await start()).json()).toMatchObject({
    data: { eligible: 1, results: [{ status: "pending_upload", job_status: "queued" }] },
  });
  expect((await api(`${endpoint}/jobs/claim`, post, null)).status).toBe(401);
  const claims = await Promise.all([claim(), claim()]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const job = claims.find((item) => item !== null)!;
  expect(job).toMatchObject({ drama_trailer_id: id, year: 2026 });
  expect(await (await start()).json()).toMatchObject({ data: { results: [{ job_status: "running" }] } });
  expect(await (await report(job.lease_id, "Missing or invalid Drive sources: video/short.intro.mp4")).json())
    .toMatchObject({ data: { status: "failed" } });
  expect(await claim()).toBeNull();
  expect(await (await api(`${endpoint}/jobs/${id}`)).json()).toMatchObject({
    data: { status: "failed", detail: expect.stringContaining("video/short.intro.mp4") },
  });
  await start();
  const retry = (await claim())!;
  expect(retry.lease_id).not.toBe(job.lease_id);
  expect((await report(job.lease_id)).status).toBe(409);

  const { image, video } = buildDramaMedia(id, directory);
  for (const { variants } of dramaImageEntries(image)) {
    for (const { name, variant } of variants) {
      await env.DRAMA_ASSET_BUCKET!.put(variant.src.slice("/assets/".length), "variant", {
        httpMetadata: { contentType: name === "open_graph" ? "image/png" : "image/webp" },
      });
    }
  }
  await env.DRAMA_ASSET_BUCKET!.put(video.vdo.short[0].src.slice("/assets/".length), "intro", {
    httpMetadata: { contentType: "video/mp4" },
  });
  expect(await (await report(retry.lease_id)).json()).toMatchObject({ data: { status: "completed", detail: null } });
  expect(await (await api(`${endpoint}/jobs/${id}`)).json()).toMatchObject({ data: { status: "completed" } });
  expect(await (await api(`/v1/drama/trailers/${id}`)).json()).toMatchObject({
    data: { drama_trailer: { is_base_png: true, is_created_webp_open_graph: true } },
  });
});

it("cleans only verified base PNGs, including Classroom's legacy key, and preserves readiness", async () => {
  const id = "classroom-behind-the-screen";
  const directory = `drama/life-story-2569/${id}`;
  const imageKey = `${directory}/image.json`;
  const legacy = `${directory}/square/s.square.png`;
  const data = env.DRAMA_CONTENT_BUCKET!;
  const assets = env.DRAMA_ASSET_BUCKET!;
  const post = { method: "POST" };
  const endpoint = "/v1/build_webp/clean_images";
  const cleanup = async (slug = id) => {
    const response = await api(`${endpoint}/${slug}`, post);
    expect(response.status).toBe(200);
    const { data } = await response.json<{ data: { results: Array<{ drama_trailer_id: string }> } }>();
    return data.results.find(({ drama_trailer_id }) => drama_trailer_id === id);
  };
  const read = async () => (await data.get(imageKey))!.json<DramaImageManifest>();
  const key = (src: string) => src.slice("/assets/".length);

  expect((await api(endpoint, post, null)).status).toBe(401);
  expect((await api(`${endpoint}/${id}`, post, null)).status).toBe(401);
  expect((await createContentParent(id)).status).toBe(201);
  expect((await api("/v1/drama/contents/th", jsonBody(contentPayload(id)))).status).toBe(201);
  expect(await cleanup()).toBeUndefined();
  const manifest = await read();
  const entries = [...dramaImageEntries(manifest)];
  const video = key(buildDramaMedia(id, directory).video.vdo.short[0].src);
  await assets.put(video, "intro video", { httpMetadata: { contentType: "video/mp4" } });
  await assets.put(legacy, "legacy base PNG");
  for (const { image, variants } of entries) {
    if (image !== entries[0].image) await assets.put(key(image.src), "base PNG");
    for (const { name, variant } of variants) {
      variant.is_generated = true;
      await assets.put(key(variant.src), "variant", {
        httpMetadata: { contentType: name === "open_graph" ? "image/png" : "image/webp" },
      });
    }
  }
  await data.put(imageKey, JSON.stringify(manifest));
  await env.DB.prepare("UPDATE drama_trailers SET is_base_png = 1, is_created_webp_open_graph = 1 WHERE drama_trailer_id = ?")
    .bind(id).run();
  expect(await cleanup("other-trailer")).toBeUndefined();
  expect(await assets.head(legacy)).not.toBeNull();

  const openGraph = key(entries[1].variants.find(({ name }) => name === "open_graph")!.variant.src);
  await assets.delete(openGraph);
  expect(await cleanup()).toMatchObject({ status: "failed", error: { code: "IMAGE_VARIANTS_UNAVAILABLE" } });
  expect(await assets.head(legacy)).not.toBeNull();
  expect((await read()).image.square[0].is_remove).toBeUndefined();
  await assets.put(openGraph, "open graph", { httpMetadata: { contentType: "image/png" } });

  // A stale manifest must prevent asset deletion.
  const conflict = new Proxy(data, {
    get(bucket, property) {
      if (property === "put") return async () => null;
      const value = Reflect.get(bucket, property);
      return typeof value === "function" ? value.bind(bucket) : value;
    },
  });
  expect(await cleanDramaBaseImages({ ...env, DB: env.DB, DRAMA_ASSET_BUCKET: assets, DRAMA_CONTENT_BUCKET: conflict }, id))
    .toMatchObject({ status: "failed", error: { code: "IMAGE_MANIFEST_CONFLICT" } });
  expect(await assets.head(legacy)).not.toBeNull();

  const results = await Promise.all([cleanup(), cleanup()]);
  expect(results).toEqual(expect.arrayContaining([
    expect.objectContaining({ status: "cleaned", removed: 12, already_absent: 1 }),
    expect.objectContaining({ status: "skipped", removed: 0, already_absent: 13 }),
  ]));
  for (const { image, variants } of dramaImageEntries(await read())) {
    expect(image.is_remove).toBe(true);
    expect(await assets.head(key(image.src))).toBeNull();
    expect(variants.every(({ variant }) => variant.is_generated)).toBe(true);
  }
  expect(await assets.head(legacy)).toBeNull();
  expect(await assets.head(openGraph)).not.toBeNull();
  expect(await assets.head(video)).not.toBeNull();
  expect((await api("/v1/drama/contents/en", jsonBody(contentPayload(id, "en")))).status).toBe(201);
  expect([...dramaImageEntries(await read())].every(({ image }) => image.is_remove)).toBe(true);
  const readiness = await api(`/v1/drama/trailers/${id}/asset-readiness`, post);
  expect(await readiness.json()).toMatchObject({ data: { is_asset_image: true, is_asset_video: true } });
});
