import { Hono, type Context } from "hono";
import { z } from "zod";
import { ApiError } from "../lib/errors";
import { parseJsonBody, parseParams, requestId } from "../lib/http";
import { dramaTrailerIdSchema } from "../schemas/drama-trailer.schema";
import {
  completedWebpTrailers, eligibleWebpTrailers, webpResult, webpUnavailable, type WebpCleanupResult, type WebpResult,
} from "../services/drama-webp.service";
import { dramaWriter, unwrapDramaWrite } from "../services/drama-writes";
import {
  claimWebpJob, finishWebpJob, getWebpLease, queueHubJob, queueWebpJob, readWebpJob, retryHubCleanup,
} from "../services/drama-webp-jobs";
import { requireHubConfig, scheduleHubDispatch } from "../services/drama-hub";
import type { AppContext, AppEnv } from "../types/env";

export const buildWebpRoutes = new Hono<AppContext>();
const trailerParams = z.strictObject({ trailer: dramaTrailerIdSchema.optional() });
const jobParams = z.strictObject({ trailer: dramaTrailerIdSchema });
const jobReport = z.strictObject({ lease_id: z.uuid(), detail: z.string().trim().min(1).max(3000).optional() });

function requireWebpStorage(env: AppEnv) {
  if (!env.DRAMA_CONTENT_BUCKET || !env.DRAMA_ASSET_BUCKET || !env.DRAMA_WRITES) {
    throw webpUnavailable();
  }
}

async function start(c: Context<AppContext>) {
  const env = c.env;
  requireWebpStorage(env);
  if (env.HUB_URL) requireHubConfig(env);
  const { trailer } = parseParams(c, trailerParams);
  const eligible = await eligibleWebpTrailers(env.DB, trailer);
  const results: WebpResult[] = [];
  for (const { drama_trailer_id: id, year, is_base_png } of eligible) {
    let result: WebpResult;
    try {
      if (is_base_png && !env.HUB_URL) {
        result = await unwrapDramaWrite(dramaWriter(env, id).verifyWebp(id));
      } else {
        const directory = `drama/life-story-${year + 543}/${id}`;
        const manifests = await Promise.all(["image", "video"].map((kind) =>
          env.DRAMA_CONTENT_BUCKET!.head(`${directory}/${kind}.json`)));
        if (manifests.some((object) => !object?.size || object.customMetadata?.deleted_at)) {
          if (!is_base_png) continue;
          throw new Error("Missing media manifest");
        }
        result = { ...webpResult(id), status: "pending_upload" };
      }
      if (result.status === "pending_upload") {
        const job = env.HUB_URL ? await queueHubJob(env.DB, id, year, "build") : await queueWebpJob(env.DB, id, year);
        if (job) result.job_status = job.status;
      }
    } catch {
      result = {
        ...webpResult(id), status: "failed",
        error: { code: "BUILD_WEBP_FAILED", message: "Uploaded media could not be finalized. Retry to resume." },
      };
    }
    if (result.error) {
      console.warn("Drama media finalization failed", {
        request_id: requestId(c), drama_trailer_id: id, code: result.error.code,
        existing: result.existing, missing: result.missing, failed: result.failed,
      });
    }
    results.push(result);
  }
  if (env.HUB_URL) {
    for (const { drama_trailer_id: id, year } of await retryHubCleanup(env.DB, trailer)) {
      const job = await queueHubJob(env.DB, id, year, "cleanup");
      results.push({ ...webpResult(id), status: "pending_cleanup", is_created_webp_open_graph: true, job_status: job?.status });
    }
    if (results.length) scheduleHubDispatch(c);
  }
  return c.json({
    data: {
      eligible: results.length,
      completed: results.filter(({ status }) => status === "completed").length,
      pending_upload: results.filter(({ status }) => status === "pending_upload").length,
      ...(env.HUB_URL && { pending_cleanup: results.filter(({ status }) => status === "pending_cleanup").length }),
      failed: results.filter(({ status }) => status === "failed").length,
      results,
    },
  });
}

async function reportJob(c: Context<AppContext>) {
  const { env } = c;
  requireWebpStorage(env);
  const { trailer } = parseParams(c, jobParams);
  const { lease_id: lease, detail } = await parseJsonBody(c, jobReport);
  const job = await getWebpLease(env.DB, trailer, lease);
  const lostLease = () => new ApiError(409, "WEBP_JOB_LEASE_EXPIRED", "This WebP job is no longer assigned to this runner.");
  if (!job) throw lostLease();
  let failure = detail ?? null;
  if (failure === null) {
    try {
      const result = await unwrapDramaWrite(dramaWriter(env, trailer).verifyWebp(trailer, job.year));
      if (!result.is_created_webp_open_graph) failure = result.error?.code ?? `FINALIZATION_${result.status.toUpperCase()}`;
    } catch {
      failure = "BUILD_WEBP_FAILED";
    }
  }
  const saved = await finishWebpJob(env.DB, trailer, lease, failure);
  if (!saved) throw lostLease();
  return c.json({ data: { ...saved, detail: failure } });
}

async function cleanImages(c: Context<AppContext>) {
  const env = c.env;
  requireWebpStorage(env);
  if (env.HUB_URL) requireHubConfig(env);
  const { trailer } = parseParams(c, trailerParams);
  const eligible = await completedWebpTrailers(env.DB, trailer);
  const force = c.req.query("force") === "true";
  const results: WebpCleanupResult[] = [];
  for (const { drama_trailer_id: id, year } of eligible) {
    let result: WebpCleanupResult;
    try {
      if (env.HUB_URL) {
        const job = await queueHubJob(env.DB, id, year, "standalone_cleanup", force);
        let status: WebpCleanupResult["status"] = "skipped";
        if (job) {
          status = job.status === "completed" && job.hub_phase === "standalone_cleanup"
            ? "completed_cleanup"
            : "pending_cleanup";
        }
        result = { drama_trailer_id: id, status, removed: 0, already_absent: 0 };
      } else {
        result = await unwrapDramaWrite(dramaWriter(env, id).cleanBaseImages(id));
      }
    } catch {
      result = {
        drama_trailer_id: id, status: "failed", removed: 0, already_absent: 0,
        error: { code: "CLEAN_IMAGES_FAILED", message: "Base PNG cleanup could not be completed. Retry to resume." },
      };
    }
    if (result.error) {
      console.warn("Drama base PNG cleanup failed", {
        request_id: requestId(c), drama_trailer_id: id, code: result.error.code,
      });
    }
    results.push(result);
  }
  const pendingCleanup = results.filter(({ status }) => status === "pending_cleanup").length;
  if (pendingCleanup) scheduleHubDispatch(c);
  return c.json({
    data: {
      eligible: eligible.length,
      cleaned: results.filter(({ status }) => status === "cleaned").length,
      skipped: results.filter(({ status }) => status === "skipped").length,
      failed: results.filter(({ status }) => status === "failed").length,
      ...(env.HUB_URL && {
        pending_cleanup: pendingCleanup,
        completed_cleanup: results.filter(({ status }) => status === "completed_cleanup").length,
      }),
      removed: results.reduce((total, result) => total + result.removed, 0),
      results,
    },
  });
}

buildWebpRoutes.post("/start", start);
buildWebpRoutes.post("/start/:trailer", start);
buildWebpRoutes.get("/jobs/:trailer", async (c) => {
  const { trailer } = parseParams(c, jobParams);
  const job = await readWebpJob(c.env.DB, trailer);
  if (!job) throw new ApiError(404, "WEBP_JOB_NOT_FOUND", "No WebP job exists for this trailer.");
  return c.json({ data: job });
});
buildWebpRoutes.post("/jobs/claim", async (c) => {
  requireWebpStorage(c.env);
  if (c.env.HUB_URL) return c.json({ data: null });
  return c.json({ data: await claimWebpJob(c.env.DB) });
});
buildWebpRoutes.post("/jobs/:trailer/report", reportJob);
buildWebpRoutes.post("/clean_images", cleanImages);
buildWebpRoutes.post("/clean_images/:trailer", cleanImages);
