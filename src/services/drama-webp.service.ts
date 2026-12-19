import { dramaAssetKey, dramaImageEntries, dramaVideoManifest, readDramaImageManifest, type DramaImageManifest } from "../lib/drama-media";
import { ApiError, isApiError } from "../lib/errors";
import { MAX_BODY_BYTES } from "../lib/http";
import type { AppEnv } from "../types/env";
import { regenerateDramaOverview } from "./drama-overview.service";

export function webpUnavailable() {
  return new ApiError(503, "BUILD_WEBP_UNAVAILABLE", "Image verification storage or coordination is not configured.");
}

export type WebpResult = {
  drama_trailer_id: string;
  status: "completed" | "pending_upload" | "pending_cleanup" | "failed" | "skipped";
  existing: number;
  missing: number;
  failed: number;
  is_created_webp_open_graph: boolean;
  video_status?: "verified" | "missing" | "invalid";
  removed_base_pngs?: number;
  job_status?: "queued" | "running" | "failed" | "completed";
  error?: { code: string; message: string };
};

export function webpResult(id: string): WebpResult {
  return {
    drama_trailer_id: id, status: "skipped", existing: 0, missing: 0, failed: 0,
    is_created_webp_open_graph: false,
  };
}

const eligibility = "deleted_at IS NULL AND is_base_png = 1 AND is_created_webp_open_graph = 0";
const cleanupEligibility = "deleted_at IS NULL AND is_created_webp_open_graph = 1";

async function selectWebpTrailers(db: D1Database, condition: string, trailer?: string) {
  const sql = `SELECT drama_trailer_id, year FROM drama_trailers WHERE ${condition}`;
  const query = trailer === undefined ? db.prepare(`${sql} ORDER BY id`)
    : db.prepare(`${sql} AND drama_trailer_id = ? ORDER BY id`).bind(trailer);
  return (await query.all<{ drama_trailer_id: string; year: number }>()).results;
}

export async function eligibleWebpTrailers(db: D1Database, trailer?: string) {
  const sql = `SELECT drama_trailer_id, year, is_base_png FROM drama_trailers
    WHERE deleted_at IS NULL AND is_created_webp_open_graph = 0`;
  const query = trailer === undefined ? db.prepare(`${sql} ORDER BY id`)
    : db.prepare(`${sql} AND drama_trailer_id = ?`).bind(trailer);
  return (await query.all<{ drama_trailer_id: string; year: number; is_base_png: number }>()).results;
}

export function completedWebpTrailers(db: D1Database, trailer?: string) {
  return selectWebpTrailers(db, cleanupEligibility, trailer);
}

function imagePlan(manifest: DramaImageManifest, directory: string) {
  const images = [...dramaImageEntries(manifest)];
  const sources = new Set<string>();
  for (const { image } of images) {
    const key = dramaAssetKey(image.src, directory);
    if (!key?.endsWith(".png")) return null;
    sources.add(key);
  }
  const targets = new Map<string, string>();
  for (const { variants } of images) {
    for (const { name, variant } of variants) {
      const key = dramaAssetKey(variant.src, directory);
      const format = name === "open_graph" ? "png" : "webp";
      if (!key?.endsWith(`.${format}`) || targets.has(key) || sources.has(key)) return null;
      targets.set(key, `image/${format}`);
    }
  }
  return { images, sources, targets };
}

function verifiedAsset(asset: R2Object | null | undefined, contentType: string) {
  return asset && asset.size > 0 && !asset.customMetadata?.deleted_at && asset.httpMetadata?.contentType === contentType;
}

async function verifyIntroVideo(data: R2Bucket, assets: R2Bucket, id: string, directory: string) {
  const object = await data.get(`${directory}/video.json`);
  if (!object) return "invalid";
  if (object.size > MAX_BODY_BYTES || object.customMetadata?.deleted_at) {
    await object.body.cancel();
    return "invalid";
  }
  const manifest = dramaVideoManifest.safeParse(await object.json().catch(() => null));
  if (!manifest.success || manifest.data.drama_trailer_id !== id) return "invalid";
  const key = dramaAssetKey(manifest.data.vdo.short[0].src, directory);
  if (!key?.startsWith(`${directory}/video/`) || !key.endsWith(".mp4")) return "invalid";
  const asset = await assets.head(key);
  if (!asset) return "missing";
  return verifiedAsset(asset, "video/mp4") ? "verified" : "invalid";
}

async function saveVerifiedManifest(
  data: R2Bucket, object: R2Object, stored: { manifest: DramaImageManifest; text: string },
) {
  const text = `${JSON.stringify(stored.manifest, null, 2)}\n`;
  const saved = text === stored.text ? object : await data.put(object.key, text, {
    onlyIf: { etagMatches: object.etag },
    httpMetadata: { ...object.httpMetadata, contentType: "application/json; charset=utf-8" },
    customMetadata: object.customMetadata,
    storageClass: object.storageClass,
  });
  const verified = saved && await data.get(object.key);
  if (!verified || verified.version !== saved?.version) {
    await verified?.body.cancel();
    return { code: "IMAGE_MANIFEST_CONFLICT", message: "The image manifest changed during verification. Retry after reviewing it." };
  }
  if (await verified.text() !== text) {
    return { code: "IMAGE_MANIFEST_VERIFICATION_FAILED", message: "The saved manifest could not be verified." };
  }
}

// Runs inside the same per-trailer coordinator as content writes and readiness checks.
export async function verifyDramaWebp(env: AppEnv, id: string, preflightYear?: number): Promise<WebpResult> {
  const { DRAMA_CONTENT_BUCKET: data, DRAMA_ASSET_BUCKET: assets } = env;
  if (!data || !assets) throw webpUnavailable();
  const result = webpResult(id);
  function fail(code: string, message: string) {
    return { ...result, status: "failed" as const, error: { code, message } };
  }

  const row = await env.DB.prepare(`SELECT year, is_base_png, is_created_webp_open_graph FROM drama_trailers
    WHERE drama_trailer_id = ? AND deleted_at IS NULL`).bind(id)
    .first<{ year: number; is_base_png: number; is_created_webp_open_graph: number }>();
  if (!row || row.is_created_webp_open_graph ||
      (preflightYear === undefined ? !row.is_base_png : preflightYear !== row.year)) {
    result.is_created_webp_open_graph = Boolean(row?.is_created_webp_open_graph);
    return result;
  }

  const directory = `drama/life-story-${row.year + 543}/${id}`;
  const manifestKey = `${directory}/image.json`;
  const object = await data.get(manifestKey);
  if (!object) return fail("IMAGE_MANIFEST_MISSING", "The trailer image manifest does not exist.");
  const stored = await readDramaImageManifest(object, id);
  if (!stored) return fail("IMAGE_MANIFEST_INVALID", "The trailer image manifest is invalid.");

  const plan = imagePlan(stored.manifest, directory);
  if (!plan) return fail("IMAGE_MANIFEST_INVALID", "A base PNG or variant destination is invalid or conflicting.");

  for (const { variants } of plan.images) {
    await Promise.all(variants.map(async ({ variant }) => {
      const key = variant.src.slice("/assets/".length);
      const asset = await assets.head(key);
      if (verifiedAsset(asset, plan.targets.get(key)!)) {
        variant.is_generated = true;
        result.existing++;
      } else {
        delete variant.is_generated;
        if (asset) result.failed++;
        else result.missing++;
      }
    }));
  }

  const error = await saveVerifiedManifest(data, object, stored);
  if (error) return fail(error.code, error.message);
  if (result.failed) return fail("IMAGE_VARIANTS_INVALID", "Some uploaded image variants are empty or have an invalid content type.");
  if (result.missing) return { ...result, status: "pending_upload" };

  result.video_status = await verifyIntroVideo(data, assets, id, directory);
  if (result.video_status === "missing") return { ...result, status: "pending_upload" };
  if (result.video_status === "invalid") {
    return fail("INTRO_VIDEO_INVALID", "The intro video manifest or uploaded MP4 is invalid.");
  }

  // Only the verified display variants and intro video are needed for publication.
  const ready = await env.DB.prepare(`UPDATE drama_trailers SET is_asset_image = 1, is_asset_video = 1, is_base_png = 1
    WHERE drama_trailer_id = ? AND year = ? AND deleted_at IS NULL AND is_created_webp_open_graph = 0`)
    .bind(id, row.year).run();
  if (ready.meta.changes !== 1) {
    return fail("TRAILER_CHANGED", "The trailer changed during media verification. Review it before retrying.");
  }
  try {
    await regenerateDramaOverview(env);
  } catch (error) {
    return fail(isApiError(error) ? error.code : "DRAMA_OVERVIEW_FAILED", "Drama overview could not be regenerated. Retry to resume.");
  }

  try {
    const cleanup = await cleanVerifiedBaseImages(data, assets, id, row.year);
    if (cleanup.error) return fail(cleanup.error.code, cleanup.error.message);
    result.removed_base_pngs = cleanup.removed;
  } catch {
    return fail("CLEAN_IMAGES_FAILED", "Base PNG cleanup could not be completed. Retry to resume.");
  }

  // Keep the trailer eligible until the overview and cleanup have both succeeded.
  const update = await env.DB.prepare(`UPDATE drama_trailers SET is_created_webp_open_graph = 1
    WHERE drama_trailer_id = ? AND year = ? AND ${eligibility}`).bind(id, row.year).run();
  if (update.meta.changes !== 1) {
    return fail("TRAILER_CHANGED", "The trailer changed during image verification. Review it before retrying.");
  }
  return { ...result, status: "completed", is_created_webp_open_graph: true };
}

export type WebpCleanupResult = {
  drama_trailer_id: string;
  status: "cleaned" | "skipped" | "failed" | "pending_cleanup" | "completed_cleanup";
  removed: number;
  already_absent: number;
  error?: { code: string; message: string };
};

// Runs in the same per-trailer coordinator as verification and content writes.
export async function cleanDramaBaseImages(env: AppEnv, id: string, expectedYear?: number): Promise<WebpCleanupResult> {
  const { DRAMA_CONTENT_BUCKET: data, DRAMA_ASSET_BUCKET: assets } = env;
  if (!data || !assets) throw webpUnavailable();
  const row = await env.DB.prepare(`SELECT year FROM drama_trailers WHERE drama_trailer_id = ? AND ${cleanupEligibility}`)
    .bind(id).first<{ year: number }>();
  if (!row || (expectedYear !== undefined && row.year !== expectedYear)) {
    return { drama_trailer_id: id, status: "skipped", removed: 0, already_absent: 0 };
  }
  return cleanVerifiedBaseImages(data, assets, id, row.year);
}

async function cleanVerifiedBaseImages(data: R2Bucket, assets: R2Bucket, id: string, year: number): Promise<WebpCleanupResult> {
  const result: WebpCleanupResult = { drama_trailer_id: id, status: "skipped", removed: 0, already_absent: 0 };
  function fail(code: string, message: string): WebpCleanupResult {
    return { ...result, status: "failed", error: { code, message } };
  }
  const directory = `drama/life-story-${year + 543}/${id}`;
  const object = await data.get(`${directory}/image.json`);
  if (!object) return fail("IMAGE_MANIFEST_MISSING", "The trailer image manifest does not exist.");
  const stored = await readDramaImageManifest(object, id);
  const plan = stored && imagePlan(stored.manifest, directory);
  if (!stored || !plan) return fail("IMAGE_MANIFEST_INVALID", "The trailer image manifest is invalid.");
  if (plan.images.some(({ variants }) => variants.some(({ variant }) => !variant.is_generated))) {
    return fail("IMAGE_VARIANTS_UNVERIFIED", "The manifest does not mark every variant as verified.");
  }
  if (id === "classroom-behind-the-screen" && year === 2026) {
    const legacySquare = `${directory}/square/s.square.png`;
    if (plan.targets.has(legacySquare)) return fail("IMAGE_MANIFEST_INVALID", "The legacy base conflicts with a variant.");
    plan.sources.add(legacySquare);
  }

  const listed = new Map<string, R2Object>();
  let cursor: string | undefined;
  do {
    const page = await assets.list({ prefix: `${directory}/`, cursor, include: ["httpMetadata", "customMetadata"] });
    for (const asset of page.objects) {
      if (plan.sources.has(asset.key) || plan.targets.has(asset.key)) listed.set(asset.key, asset);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  if ([...plan.targets].some(([key, type]) => !verifiedAsset(listed.get(key), type))) {
    return fail("IMAGE_VARIANTS_UNAVAILABLE", "Some verified variants are missing or invalid in the asset bucket.");
  }
  const existing = [...plan.sources].filter((key) => listed.has(key));
  result.already_absent = plan.sources.size - existing.length;
  const needsMarkers = plan.images.some(({ image }) => !image.is_remove);
  if (!needsMarkers && !existing.length) return result;
  for (const { image } of plan.images) image.is_remove = true;
  const error = await saveVerifiedManifest(data, object, stored);
  if (error) return fail(error.code, error.message);

  // The manifest stays marked if a delete is interrupted, so a retry can finish.
  if (existing.length) await assets.delete(existing);
  return { ...result, status: "cleaned", removed: existing.length };
}
