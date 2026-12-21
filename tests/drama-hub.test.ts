import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import app from "../src/index";
import { buildDramaMedia, dramaImageEntries } from "../src/lib/drama-media";
import { contentPayload, createContentParent } from "./drama-content-helpers";
import { api, jsonBody } from "./helpers";

it("dispatches build and cleanup, ignores repeated callbacks, and retries failed cleanup without rebuilding", async () => {
  const id = "hub-trailer";
  const directory = `drama/life-story-2569/${id}`;
  const config = {
    ...env, DB: env.DB, DRAMA_WRITES: env.DRAMA_WRITES,
    DRAMA_CONTENT_BUCKET: env.DRAMA_CONTENT_BUCKET, DRAMA_ASSET_BUCKET: env.DRAMA_ASSET_BUCKET,
    API_TOKEN: env.API_TOKEN, HUB_URL: "https://hub.example.test",
    HUB_JOB_TOKEN: "hub-requests", HUB_CALLBACK_TOKEN: "hub-results",
    HUB_ACCESS_CLIENT_ID: "access-id", HUB_ACCESS_CLIENT_SECRET: "access-secret",
  };
  const fetchHub = vi.fn(async (_url: URL, _init: RequestInit) => new Response(null, { status: 202 }));
  const endpoint = "/v1/build_webp";
  async function post(path: string, token = env.API_TOKEN, body?: unknown) {
    const ctx = createExecutionContext();
    const init = jsonBody(body);
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const response = await app.request(`https://connect.test${path}`, { ...init, headers }, config, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }
  const status = async () => (await (await api(`${endpoint}/jobs/${id}`)).json<{ data: unknown }>()).data;
  function dispatched(action: string, phase: string) {
    const call = fetchHub.mock.calls.at(-1)!;
    expect(call[0].pathname).toBe(`${endpoint}/${action}`);
    const headers = new Headers(call[1].headers);
    expect(headers.get("Authorization")).toBe("Bearer hub-requests");
    expect(headers.get("CF-Access-Client-Id")).toBe("access-id");
    expect(headers.get("CF-Access-Client-Secret")).toBe("access-secret");
    const { job_id, drama_trailer_id, year, phase: dispatchedPhase } = JSON.parse(String(call[1].body));
    expect({ drama_trailer_id, year, dispatchedPhase }).toEqual({ drama_trailer_id: id, year: 2026, dispatchedPhase: phase });
    return { job_id, drama_trailer_id, phase };
  }

  expect((await createContentParent(id)).status).toBe(201);
  expect((await api("/v1/drama/contents/th", jsonBody(contentPayload(id)))).status).toBe(201);
  expect((await api("/v1/drama/contents/en", jsonBody(contentPayload(id, "en")))).status).toBe(201);
  const { image, video } = buildDramaMedia(id, directory);
  for (const { variants } of dramaImageEntries(image)) {
    for (const { name, variant } of variants) {
      await env.DRAMA_ASSET_BUCKET!.put(variant.src.slice("/assets/".length), "variant", {
        httpMetadata: { contentType: name === "open_graph" ? "image/png" : "image/webp" },
      });
    }
  }
  const trailer = async () => (await api(`/v1/drama/trailers/${id}`)).json();

  vi.stubGlobal("fetch", fetchHub);
  try {
    const report = (job: { phase: string }, error: string | null = null, token = config.HUB_CALLBACK_TOKEN) =>
      post("/internal/build_webp/result", token, { ...job, error, ...(job.phase === "build" && {
        readiness: { is_base_png: true, is_asset_image: true, is_asset_video: error === null },
      }) });

    expect(await (await post(`${endpoint}/start/${id}`)).json()).toMatchObject({
      data: { results: [{ status: "pending_upload", job_status: "running" }] },
    });
    const partial = dispatched("local_start", "build");
    expect((await report(partial, "BUILD_LOCAL_FAILED")).status).toBe(204);
    expect(await trailer()).toMatchObject({
      data: { drama_trailer: { is_base_png: true, is_asset_image: true, is_asset_video: false, is_published: false } },
    });
    expect(await env.DRAMA_CONTENT_BUCKET!.head("drama/overview.json")).toBeNull();
    await env.DRAMA_ASSET_BUCKET!.put(video.vdo.short[0].src.slice("/assets/".length), "intro", {
      httpMetadata: { contentType: "video/mp4" },
    });
    expect((await post(`${endpoint}/start/${id}`)).status).toBe(200);
    const build = dispatched("local_start", "build");
    expect(build.job_id).not.toBe(partial.job_id);
    expect((await report(build, null, config.HUB_JOB_TOKEN)).status).toBe(401);
    expect((await report(build)).status).toBe(204);
    expect((await report(build)).status).toBe(204);
    expect(await status()).toMatchObject({ status: "running", hub_phase: "cleanup" });
    expect(await trailer()).toMatchObject({
      data: { drama_trailer: { is_base_png: true, is_asset_image: true, is_asset_video: true, is_published: true } },
    });

    const cleanup = dispatched("local_clean_images", "cleanup");
    await env.DB.prepare("UPDATE drama_webp_jobs SET hub_dispatch_at = 0 WHERE drama_trailer_id = ?").bind(id).run();
    const ctx = createExecutionContext();
    app.scheduled(createScheduledController({ cron: "* * * * *" }), config, ctx);
    await waitOnExecutionContext(ctx);
    expect(dispatched("local_clean_images", "cleanup")).toEqual(cleanup);
    expect((await report(cleanup, "CLEAN_LOCAL_FAILED")).status).toBe(204);
    expect(await status()).toMatchObject({ status: "failed", detail: "CLEAN_LOCAL_FAILED" });

    expect(await (await post(`${endpoint}/start/${id}`)).json()).toMatchObject({ data: { pending_cleanup: 1 } });
    const retry = dispatched("local_clean_images", "cleanup");
    expect(retry.job_id).not.toBe(cleanup.job_id);
    expect((await report(cleanup)).status).toBe(204);
    expect(await status()).toMatchObject({ status: "running", hub_phase: "cleanup" });
    expect((await report(retry)).status).toBe(204);
    expect(await status()).toMatchObject({ status: "completed" });
    expect(await (await post(`${endpoint}/start?reconcile=true`)).json()).toMatchObject({
      data: { results: [{ drama_trailer_id: id, is_published: true, job_status: "running" }] },
    });
    expect((await report(dispatched("local_start", "build"))).status).toBe(204);
    expect((await report(dispatched("local_clean_images", "cleanup"))).status).toBe(204);

    expect(await (await post(`${endpoint}/clean_images/${id}`)).json()).toMatchObject({ data: { pending_cleanup: 1 } });
    const standalone = dispatched("local_clean_images", "standalone_cleanup");
    const dispatches = fetchHub.mock.calls.length;
    expect(await (await post(`${endpoint}/clean_images/${id}?force=true`)).json()).toMatchObject({
      data: { pending_cleanup: 1, completed_cleanup: 0, results: [{ status: "pending_cleanup" }] },
    });
    expect(fetchHub).toHaveBeenCalledTimes(dispatches);
    expect((await report(standalone)).status).toBe(204);
    expect(await status()).toMatchObject({ status: "completed", hub_phase: "standalone_cleanup" });

    for (const path of [`${endpoint}/clean_images/${id}`, `${endpoint}/clean_images`]) {
      expect(await (await post(path)).json()).toMatchObject({
        data: { pending_cleanup: 0, completed_cleanup: 1, results: [{ drama_trailer_id: id, status: "completed_cleanup" }] },
      });
    }
    expect(fetchHub).toHaveBeenCalledTimes(dispatches);
    expect(await status()).toMatchObject({ status: "completed" });

    expect(await (await post(`${endpoint}/clean_images/${id}?force=true`)).json()).toMatchObject({
      data: { pending_cleanup: 1, completed_cleanup: 0 },
    });
    const forced = dispatched("local_clean_images", "standalone_cleanup");
    expect(forced.job_id).not.toBe(standalone.job_id);
    expect((await report(forced, "CLEAN_LOCAL_FAILED")).status).toBe(204);
    expect(await (await post(`${endpoint}/clean_images/${id}`)).json()).toMatchObject({
      data: { pending_cleanup: 1, completed_cleanup: 0 },
    });
    expect(dispatched("local_clean_images", "standalone_cleanup").job_id).not.toBe(forced.job_id);
  } finally {
    vi.unstubAllGlobals();
  }
});
