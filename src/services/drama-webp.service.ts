import { dramaAssetKey, dramaImageEntries, dramaVideoManifest, readDramaImageManifest, type DramaImageManifest } from "../lib/drama-media";
import { ApiError, isApiError } from "../lib/errors";
import { MAX_BODY_BYTES } from "../lib/http";
import type { AppEnv } from "../types/env";
import { dramaOverviewWriter, unwrapDramaWrite } from "./drama-writes";

export function webpUnavailable() {
  return new ApiError(503, "BUILD_WEBP_UNAVAILABLE", "Image verification storage or coordination is not configured.");
}

export type WebpResult = {
  drama_trailer_id: string;
  status: "completed" | "pending_upload" | "pending_content" | "pending_cleanup" | "failed" | "skipped";
  existing: number;
  missing: number;
  failed: number;
  is_base_png: boolean;
  is_asset_image: boolean;
  is_asset_video: boolean;
  is_published: boolean;
  video_status?: "verified" | "missing" | "invalid";
  removed_base_pngs?: number;
  job_status?: "queued" | "running" | "failed" | "completed";
  error?: { code: string; message: string };
};

type ReadinessRow = { is_base_png: number; is_asset_image: number; is_asset_video: number; is_published: number };
const readinessColumns = "is_base_png, is_asset_image, is_asset_video, is_published";

export function webpResult(id: string, row?: ReadinessRow | null): WebpResult {
  return {
    drama_trailer_id: id, status: "skipped", existing: 0, missing: 0, failed: 0,
    is_base_png: Boolean(row?.is_base_png), is_asset_image: Boolean(row?.is_asset_image),
    is_asset_video: Boolean(row?.is_asset_video), is_published: Boolean(row?.is_published),
  };
}

const cleanupEligibility = "deleted_at IS NULL AND is_asset_image = 1 AND is_asset_video = 1";

async function selectWebpTrailers(db: D1Database, condition: string, trailer?: string) {
  const sql = `SELECT drama_trailer_id, year FROM drama_trailers WHERE ${condition}`;
  const query = trailer === undefined ? db.prepare(`${sql} ORDER BY id`)
    : db.prepare(`${sql} AND drama_trailer_id = ? ORDER BY id`).bind(trailer);
  return (await query.all<{ drama_trailer_id: string; year: number }>()).results;
}

export async function eligibleWebpTrailers(db: D1Database, trailer?: string, reconcile = false) {
  const sql = `SELECT drama_trailer_id, year, ${readinessColumns} FROM drama_trailers AS t
    WHERE deleted_at IS NULL AND (? = 1 OR is_asset_image = 0 OR is_asset_video = 0 OR
      (is_published = 0 AND is_cdn_data = 1) OR EXISTS (
        SELECT 1 FROM drama_webp_jobs AS j WHERE j.drama_trailer_id = t.drama_trailer_id
        AND j.year = t.year AND j.status = 'failed'
        AND ((j.hub_phase = 'build' AND COALESCE(j.detail, '') <> 'FINALIZATION_PENDING_CONTENT')
          OR (j.hub_phase IS NULL AND j.detail = 'CLEAN_IMAGES_FAILED'))
      ))`;
  const query = trailer === undefined ? db.prepare(`${sql} ORDER BY id`).bind(Number(reconcile))
    : db.prepare(`${sql} AND drama_trailer_id = ?`).bind(Number(reconcile), trailer);
  return (await query.all<{ drama_trailer_id: string; year: number } & ReadinessRow>()).results;
}

export function completedWebpTrailers(db: D1Database, trailer?: string) {
  return selectWebpTrailers(db, cleanupEligibility, trailer);
}

function imagePlan(manifest: DramaImageManifest, directory: string) {
  const images = [...dramaImageEntries(manifest)];
  const sources = new Set<string>();
  for (const { group, image } of images) {
    const key = dramaAssetKey(image.src, directory);
    if (!key?.endsWith(".png") || key.slice(0, key.lastIndexOf("/")) !== `${directory}/${group}` || sources.has(key)) return null;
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

async function verifyIntroVideo(data: R2Bucket, assets: R2Bucket, id: string, directory: string): Promise<AssetCheck> {
  const object = await data.get(`${directory}/video.json`);
  if (!object) return { status: "manifest_missing", missing: [] };
  if (object.size > MAX_BODY_BYTES || object.customMetadata?.deleted_at) {
    await object.body.cancel();
    return { status: "manifest_invalid", missing: [] };
  }
  const manifest = dramaVideoManifest.safeParse(await object.json().catch(() => null));
  if (!manifest.success || manifest.data.drama_trailer_id !== id) return { status: "manifest_invalid", missing: [] };
  const { src } = manifest.data.vdo.short[0];
  const key = dramaAssetKey(src, directory);
  if (!key?.startsWith(`${directory}/video/`) || !key.endsWith(".mp4")) return { status: "manifest_invalid", missing: [] };
  const asset = await assets.head(key);
  if (!verifiedAsset(asset, "video/mp4")) return { status: asset ? "assets_invalid" : "assets_missing", missing: [src] };
  return { status: "ready", missing: [] };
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

type AssetCheck = {
  status: "ready" | "manifest_missing" | "manifest_invalid" | "assets_missing" | "assets_invalid";
  missing: string[];
  error?: WebpResult["error"];
};

async function verifyImageVariants(
  data: R2Bucket, assets: R2Bucket, id: string, directory: string, result?: WebpResult,
): Promise<AssetCheck> {
  const object = await data.get(`${directory}/image.json`);
  if (!object) return { status: "manifest_missing", missing: [] };
  const stored = await readDramaImageManifest(object, id);
  const plan = stored && imagePlan(stored.manifest, directory);
  if (!stored || !plan) return { status: "manifest_invalid", missing: [] };

  const missing: string[] = [];
  const invalid: string[] = [];
  for (const { variants } of plan.images) {
    await Promise.all(variants.map(async ({ variant }) => {
      const key = variant.src.slice("/assets/".length);
      const asset = await assets.head(key);
      if (verifiedAsset(asset, plan.targets.get(key)!)) {
        variant.is_generated = true;
      } else {
        delete variant.is_generated;
        (asset ? invalid : missing).push(variant.src);
      }
    }));
  }

  const status = invalid.length ? "assets_invalid" : missing.length ? "assets_missing" : "ready";
  if (!result) return { status, missing: [...missing, ...invalid] };
  result.missing = missing.length;
  result.failed = invalid.length;
  result.existing = plan.targets.size - result.missing - result.failed;
  const error = await saveVerifiedManifest(data, object, stored);
  return { status, missing: [...missing, ...invalid], ...(error && { error }) };
}

export async function verifyDramaMedia(env: AppEnv, id: string, year: number, result?: WebpResult) {
  const { DRAMA_CONTENT_BUCKET: data, DRAMA_ASSET_BUCKET: assets } = env;
  if (!data || !assets) throw webpUnavailable();
  const directory = `drama/life-story-${year + 543}/${id}`;
  return Promise.allSettled([
    verifyImageVariants(data, assets, id, directory, result),
    verifyIntroVideo(data, assets, id, directory),
  ]);
}

export async function saveMediaReadiness(
  db: D1Database, id: string, year: number, image: boolean | null, video: boolean | null, basePng?: boolean | null,
) {
  return db.prepare(`UPDATE drama_trailers SET
    is_asset_image = COALESCE(?1, is_asset_image), is_asset_video = COALESCE(?2, is_asset_video),
    is_base_png = COALESCE(?3, is_base_png),
    is_published = CASE WHEN ?1 = 0 OR ?2 = 0 THEN 0 ELSE is_published END
    WHERE drama_trailer_id = ?4 AND year = ?5 AND deleted_at IS NULL
    RETURNING ${readinessColumns}, is_cdn_data`)
    .bind(image === null ? null : Number(image), video === null ? null : Number(video),
      basePng == null ? null : Number(basePng), id, year).first<ReadinessRow & { is_cdn_data: number }>();
}

// Runs inside the same per-trailer coordinator as content writes and readiness checks.
export async function verifyDramaWebp(env: AppEnv, id: string, expectedYear?: number, basePng?: boolean | null): Promise<WebpResult> {
  const { DRAMA_CONTENT_BUCKET: data, DRAMA_ASSET_BUCKET: assets } = env;
  if (!data || !assets) throw webpUnavailable();
  const row = await env.DB.prepare(`SELECT year, ${readinessColumns} FROM drama_trailers
    WHERE drama_trailer_id = ? AND deleted_at IS NULL`).bind(id).first<{ year: number } & ReadinessRow>();
  const result = webpResult(id, row);
  if (!row || (expectedYear !== undefined && expectedYear !== row.year)) return result;

  const [imageCheck, videoCheck] = await verifyDramaMedia(env, id, row.year, result);
  const image = imageCheck.status === "fulfilled" ? imageCheck.value : null;
  const video = videoCheck.status === "fulfilled" ? videoCheck.value : null;
  const saved = await saveMediaReadiness(env.DB, id, row.year,
    image && image.status === "ready", video && video.status === "ready", basePng);
  function fail(code: string, message: string) {
    return { ...result, status: "failed" as const, error: { code, message } };
  }
  if (!saved) return fail("TRAILER_CHANGED", "The trailer changed during media verification. Review it before retrying.");
  result.is_base_png = Boolean(saved.is_base_png);
  result.is_asset_image = Boolean(saved.is_asset_image);
  result.is_asset_video = Boolean(saved.is_asset_video);
  result.is_published = Boolean(saved.is_published);
  if (!image || !video) return fail("MEDIA_VERIFICATION_FAILED", "Drama assets could not be verified. Retry to resume.");
  result.video_status = video.status === "ready" ? "verified" : video.status === "assets_missing" ? "missing" : "invalid";
  if (image.error) return fail(image.error.code, image.error.message);
  if (image.status === "manifest_missing") return fail("IMAGE_MANIFEST_MISSING", "The trailer image manifest does not exist.");
  if (image.status === "manifest_invalid") return fail("IMAGE_MANIFEST_INVALID", "The trailer image manifest is invalid.");
  if (image.status === "assets_invalid") return fail("IMAGE_VARIANTS_INVALID", "Some uploaded variants have invalid object metadata.");
  if (result.video_status === "invalid") return fail("INTRO_VIDEO_INVALID", "The intro video manifest or uploaded MP4 is invalid.");
  if (!result.is_asset_image || !result.is_asset_video) return { ...result, status: "pending_upload" };
  if (!saved.is_cdn_data) return { ...result, status: "pending_content" };

  try {
    const overview = await unwrapDramaWrite(dramaOverviewWriter(env).regenerateOverview());
    result.is_published = overview.document.years.some(({ active_trailers }) =>
      active_trailers.some(({ drama_trailer_id }) => drama_trailer_id === id));
    if (!result.is_published) return { ...result, status: "pending_content" };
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

  return { ...result, status: "completed" };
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
