import { Hono, type Context } from "hono";
import { z } from "zod";
import { ApiError } from "../lib/errors";
import { parseJsonBody } from "../lib/http";
import { dramaTrailerIdSchema } from "../schemas/drama-trailer.schema";
import type { AppContext, AppEnv } from "../types/env";
import { activeHubJob, advanceHubJob, dueHubJobs, recordHubDispatch, reserveHubDispatch } from "./drama-webp-jobs";
import { dramaWriter, unwrapDramaWrite } from "./drama-writes";

export const dramaHubCallbacks = new Hono<AppContext>();

const hubResult = z.strictObject({
  job_id: z.uuid(),
  drama_trailer_id: dramaTrailerIdSchema,
  phase: z.enum(["build", "cleanup", "standalone_cleanup"]),
  error: z.enum(["BUILD_LOCAL_FAILED", "CLEAN_LOCAL_FAILED", "LOCAL_MOUNT_UNAVAILABLE"]).nullable(),
});

export function requireHubConfig(env: AppEnv) {
  const url = env.HUB_URL ? URL.parse(env.HUB_URL) : null;
  const loopback = url?.protocol === "http:" && url.hostname === "127.0.0.1";
  if (!url || url.pathname !== "/" || url.username || url.password || url.search || url.hash ||
      (!loopback && url.protocol !== "https:") || !env.HUB_JOB_TOKEN || !env.HUB_CALLBACK_TOKEN ||
      (!loopback && (!env.HUB_ACCESS_CLIENT_ID || !env.HUB_ACCESS_CLIENT_SECRET))) {
    throw new ApiError(503, "WEBP_HUB_UNAVAILABLE", "Hub integration is not configured.");
  }
  return url;
}

export async function dispatchHubJobs(env: AppEnv) {
  if (!env.HUB_URL) return;
  const origin = requireHubConfig(env);
  const jobs = await dueHubJobs(env.DB);
  await Promise.all(jobs.map(async (job) => {
    if (!await reserveHubDispatch(env.DB, job)) return;
    const action = job.hub_phase === "build" ? "local_start" : "local_clean_images";
    const headers = new Headers({
      "Authorization": `Bearer ${env.HUB_JOB_TOKEN}`,
      "Content-Type": "application/json",
    });
    if (env.HUB_ACCESS_CLIENT_ID && env.HUB_ACCESS_CLIENT_SECRET) {
      headers.set("CF-Access-Client-Id", env.HUB_ACCESS_CLIENT_ID);
      headers.set("CF-Access-Client-Secret", env.HUB_ACCESS_CLIENT_SECRET);
    }
    let detail: string | null = null;
    try {
      const response = await fetch(new URL(`/v1/build_webp/${action}`, origin), {
        method: "POST",
        headers,
        body: JSON.stringify({
          job_id: job.hub_job_id,
          drama_trailer_id: job.drama_trailer_id,
          year: job.year,
          phase: job.hub_phase,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
      if (response.status !== 202) {
        detail = "HUB_DISPATCH_REJECTED";
        console.warn("Drama Hub dispatch rejected", { drama_trailer_id: job.drama_trailer_id, status: response.status });
      }
    } catch {
      detail = "HUB_DISPATCH_UNAVAILABLE";
      console.warn("Drama Hub dispatch unavailable", { drama_trailer_id: job.drama_trailer_id });
    }
    await recordHubDispatch(env.DB, job, detail);
  }));
}

export function scheduleHubDispatch(c: Context<AppContext>) {
  c.executionCtx.waitUntil(dispatchHubJobs(c.env).catch(() => console.warn("Drama Hub dispatch failed")));
}

dramaHubCallbacks.post("/internal/build_webp/result", async (c) => {
  const { env } = c;
  if (!env.HUB_URL || !env.HUB_CALLBACK_TOKEN) return c.notFound();
  const header = c.req.header("Authorization") ?? "";
  const encoder = new TextEncoder();
  const [actual, expected] = await Promise.all([header, `Bearer ${env.HUB_CALLBACK_TOKEN}`].map((value) =>
    crypto.subtle.digest("SHA-256", encoder.encode(value))));
  if (!crypto.subtle.timingSafeEqual(actual, expected)) {
    throw new ApiError(401, "UNAUTHORIZED", "Invalid Hub credentials.");
  }
  const { drama_trailer_id: id, job_id: jobId, phase, error } = await parseJsonBody(c, hubResult);
  const job = await activeHubJob(env.DB, id, jobId, phase);
  if (!job) return c.body(null, 204);
  let detail: string | null = error;
  if (!detail && phase === "build") {
    const result = await unwrapDramaWrite(dramaWriter(env, id).verifyWebp(id, job.year));
    if (!result.is_created_webp_open_graph) detail = result.error?.code ?? `FINALIZATION_${result.status.toUpperCase()}`;
  }
  if (!detail && phase === "standalone_cleanup") {
    const result = await unwrapDramaWrite(dramaWriter(env, id).cleanBaseImages(id, job.year));
    detail = result.error?.code ?? null;
  }
  await advanceHubJob(env.DB, job, detail);
  if (phase === "build" && detail === null) scheduleHubDispatch(c);
  return c.body(null, 204);
});
