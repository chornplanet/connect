import { dramaAssetKey, dramaImageEntries, readDramaImageManifest } from "../lib/drama-media";
import { ApiError } from "../lib/errors";
import type { AppEnv } from "../types/env";

export function webpUnavailable() {
  return new ApiError(503, "BUILD_WEBP_UNAVAILABLE", "Image verification storage or coordination is not configured.");
}

export type WebpResult = {
  drama_trailer_id: string;
  status: "completed" | "pending_upload" | "failed" | "skipped";
  existing: number;
  missing: number;
  failed: number;
  is_created_webp_open_graph: boolean;
  error?: { code: string; message: string };
};

export function webpResult(id: string): WebpResult {
  return {
    drama_trailer_id: id, status: "skipped", existing: 0, missing: 0, failed: 0,
    is_created_webp_open_graph: false,
  };
}

const eligibility = "deleted_at IS NULL AND is_base_png = 1 AND is_created_webp_open_graph = 0";

export async function eligibleWebpTrailers(db: D1Database) {
  return (await db.prepare(`SELECT drama_trailer_id FROM drama_trailers WHERE ${eligibility} ORDER BY id`)
    .all<{ drama_trailer_id: string }>()).results;
}

// Runs inside the same per-trailer coordinator as content writes and readiness checks.
export async function verifyDramaWebp(env: AppEnv, id: string): Promise<WebpResult> {
  const { DRAMA_CONTENT_BUCKET: data, DRAMA_ASSET_BUCKET: assets } = env;
  if (!data || !assets) throw webpUnavailable();
  const result = webpResult(id);
  function fail(code: string, message: string) {
    return { ...result, status: "failed" as const, error: { code, message } };
  }

  const row = await env.DB.prepare(`SELECT year, is_base_png, is_created_webp_open_graph FROM drama_trailers
    WHERE drama_trailer_id = ? AND deleted_at IS NULL`).bind(id)
    .first<{ year: number; is_base_png: number; is_created_webp_open_graph: number }>();
  if (!row?.is_base_png || row.is_created_webp_open_graph) {
    result.is_created_webp_open_graph = Boolean(row?.is_created_webp_open_graph);
    return result;
  }

  const directory = `drama/life-story-${row.year + 543}/${id}`;
  const manifestKey = `${directory}/image.json`;
  const object = await data.get(manifestKey);
  if (!object) return fail("IMAGE_MANIFEST_MISSING", "The trailer image manifest does not exist.");
  const stored = await readDramaImageManifest(object, id);
  if (!stored) return fail("IMAGE_MANIFEST_INVALID", "The trailer image manifest is invalid.");

  const images = [...dramaImageEntries(stored.manifest)];
  const sources = new Set(images.map(({ image }) => image.src));
  const targets = new Set<string>();
  for (const { image, variants } of images) {
    if (!dramaAssetKey(image.src, directory) || !image.src.endsWith(".png")) {
      return fail("IMAGE_MANIFEST_INVALID", "A base PNG path is invalid.");
    }
    for (const { name, variant } of variants) {
      const suffix = name === "open_graph" ? ".png" : ".webp";
      if (!dramaAssetKey(variant.src, directory) || !variant.src.endsWith(suffix) ||
          targets.has(variant.src) || sources.has(variant.src)) {
        return fail("IMAGE_MANIFEST_INVALID", "A variant destination is invalid or duplicated.");
      }
      targets.add(variant.src);
    }
  }

  for (const { variants } of images) {
    await Promise.all(variants.map(async ({ name, variant }) => {
      const asset = await assets.head(variant.src.slice("/assets/".length));
      const type = name === "open_graph" ? "image/png" : "image/webp";
      if (asset && asset.size > 0 && !asset.customMetadata?.deleted_at && asset.httpMetadata?.contentType === type) {
        variant.is_generated = true;
        result.existing++;
      } else {
        delete variant.is_generated;
        if (asset) result.failed++;
        else result.missing++;
      }
    }));
  }

  const text = `${JSON.stringify(stored.manifest, null, 2)}\n`;
  const metadata = { ...object.httpMetadata, contentType: "application/json; charset=utf-8" };
  const saved = text === stored.text ? object : await data.put(manifestKey, text, {
    onlyIf: { etagMatches: object.etag },
    httpMetadata: metadata,
    customMetadata: object.customMetadata,
  });
  const verified = saved && await data.get(manifestKey);
  if (!saved || !verified || verified.version !== saved.version) {
    await verified?.body.cancel();
    return fail("IMAGE_MANIFEST_CONFLICT", "The image manifest changed during verification. Retry after reviewing it.");
  }
  if (await verified.text() !== text) {
    return fail("IMAGE_MANIFEST_VERIFICATION_FAILED", "The saved manifest could not be verified.");
  }
  if (result.failed) return fail("IMAGE_VARIANTS_INVALID", "Some uploaded image variants are empty or have an invalid content type.");
  if (result.missing) return { ...result, status: "pending_upload" };

  const update = await env.DB.prepare(`UPDATE drama_trailers SET is_created_webp_open_graph = 1
    WHERE drama_trailer_id = ? AND year = ? AND ${eligibility}`).bind(id, row.year).run();
  if (update.meta.changes !== 1) {
    return fail("TRAILER_CHANGED", "The trailer changed during image verification. Review it before retrying.");
  }
  return { ...result, status: "completed", is_created_webp_open_graph: true };
}
