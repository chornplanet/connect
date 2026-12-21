import { ApiError } from "../lib/errors";
import type { AppEnv } from "../types/env";
import { getDramaTrailer } from "./drama-trailer.service";
import { saveMediaReadiness, verifyDramaMedia } from "./drama-webp.service";

// Invoked by the per-trailer coordinator so manifest writes cannot interleave.
export async function refreshDramaAssets(env: AppEnv, id: string) {
  const { drama_trailer: { year } } = await getDramaTrailer(env.DB, id);
  if (!env.DRAMA_CONTENT_BUCKET || !env.DRAMA_ASSET_BUCKET) {
    throw new ApiError(503, "DRAMA_ASSET_STORAGE_UNAVAILABLE", "Drama data and asset storage must be configured.");
  }
  const [imageCheck, videoCheck] = await verifyDramaMedia(env, id, year);
  const image = imageCheck.status === "fulfilled" ? imageCheck.value : null;
  const video = videoCheck.status === "fulfilled" ? videoCheck.value : null;
  const saved = await saveMediaReadiness(env.DB, id, year, image && image.status === "ready", video && video.status === "ready");
  if (!image || !video || !saved) {
    throw new ApiError(503, "DRAMA_ASSET_STORAGE_UNAVAILABLE", "Drama assets could not be verified. Retry to resume.");
  }
  return {
    drama_trailer_id: id, is_asset_image: Boolean(saved.is_asset_image),
    is_asset_video: Boolean(saved.is_asset_video), image, video,
  };
}
