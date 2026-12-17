import { Hono } from "hono";
import { requestId } from "../lib/http";
import {
  completedWebpTrailers, eligibleWebpTrailers, webpResult, webpUnavailable, type WebpCleanupResult, type WebpResult,
} from "../services/drama-webp.service";
import { dramaWriter, unwrapDramaWrite } from "../services/drama-writes";
import type { AppContext, AppEnv } from "../types/env";

export const buildWebpRoutes = new Hono<AppContext>();

function requireWebpStorage(env: AppEnv) {
  if (!env.DRAMA_CONTENT_BUCKET || !env.DRAMA_ASSET_BUCKET || !env.DRAMA_WRITES) {
    throw webpUnavailable();
  }
}

buildWebpRoutes.post("/start", async (c) => {
  const env = c.env;
  requireWebpStorage(env);
  const eligible = await eligibleWebpTrailers(env.DB);
  const results: WebpResult[] = [];
  for (const { drama_trailer_id: id } of eligible) {
    let result: WebpResult;
    try {
      result = await unwrapDramaWrite(dramaWriter(env, id).verifyWebp(id));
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
  return c.json({
    data: {
      eligible: eligible.length,
      completed: results.filter(({ status }) => status === "completed").length,
      pending_upload: results.filter(({ status }) => status === "pending_upload").length,
      failed: results.filter(({ status }) => status === "failed").length,
      results,
    },
  });
});

buildWebpRoutes.post("/clean_images", async (c) => {
  const env = c.env;
  requireWebpStorage(env);
  const eligible = await completedWebpTrailers(env.DB);
  const results: WebpCleanupResult[] = [];
  for (const { drama_trailer_id: id } of eligible) {
    let result: WebpCleanupResult;
    try {
      result = await unwrapDramaWrite(dramaWriter(env, id).cleanBaseImages(id));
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
  return c.json({
    data: {
      eligible: eligible.length,
      cleaned: results.filter(({ status }) => status === "cleaned").length,
      skipped: results.filter(({ status }) => status === "skipped").length,
      failed: results.filter(({ status }) => status === "failed").length,
      removed: results.reduce((total, result) => total + result.removed, 0),
      results,
    },
  });
});
