import { Hono } from "hono";
import { requestId } from "../lib/http";
import { eligibleWebpTrailers, webpResult, webpUnavailable, type WebpResult } from "../services/drama-webp.service";
import { dramaWriter, unwrapDramaWrite } from "../services/drama-writes";
import type { AppContext } from "../types/env";

export const buildWebpRoutes = new Hono<AppContext>();

buildWebpRoutes.post("/start", async (c) => {
  const env = c.env;
  if (!env.DRAMA_CONTENT_BUCKET || !env.DRAMA_ASSET_BUCKET || !env.DRAMA_WRITES) {
    throw webpUnavailable();
  }
  const eligible = await eligibleWebpTrailers(env.DB);
  const results: WebpResult[] = [];
  for (const { drama_trailer_id: id } of eligible) {
    let result: WebpResult;
    try {
      result = await unwrapDramaWrite(dramaWriter(env, id).verifyWebp(id));
    } catch {
      result = {
        ...webpResult(id), status: "failed",
        error: { code: "BUILD_WEBP_FAILED", message: "Uploaded images could not be verified. Retry to resume." },
      };
    }
    if (result.error) {
      console.warn("Drama image verification failed", {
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
