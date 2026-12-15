import { dramaImageManifest, dramaVideoManifest } from "../lib/drama-media";
import { ApiError } from "../lib/errors";
import { MAX_BODY_BYTES } from "../lib/http";
import type { AppEnv } from "../types/env";
import { getDramaTrailer } from "./drama-trailer.service";

type Kind = "image" | "video";
type Check = { status: "ready" | "manifest_missing" | "manifest_invalid" | "assets_missing"; missing: string[] };

function sources(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(sources);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, entry]) => key === "src" && typeof entry === "string" ? [entry] : sources(entry));
}

async function verify(data: R2Bucket, assets: R2Bucket, path: string, id: string, kind: Kind): Promise<Check> {
  const key = path.slice(1);
  const directory = key.slice(0, -(kind.length + ".json".length + 1));
  const object = await data.get(key);
  if (!object) return { status: "manifest_missing", missing: [] };
  if (object.size > MAX_BODY_BYTES || object.customMetadata?.deleted_at) {
    await object.body.cancel();
    return { status: "manifest_invalid", missing: [] };
  }

  const text = await object.text();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { status: "manifest_invalid", missing: [] };
  }
  const schema = kind === "image" ? dramaImageManifest : dramaVideoManifest;
  const result = schema.safeParse(raw);
  if (!result.success || result.data.drama_trailer_id !== id) return { status: "manifest_invalid", missing: [] };

  const paths = [...new Set(sources(result.data))];
  const prefix = `/assets/${directory}/`;
  const validSuffix = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/;
  if (!paths.length || paths.some((src) => !src.startsWith(prefix) || !validSuffix.test(src.slice(prefix.length)))) {
    return { status: "manifest_invalid", missing: [] };
  }

  const missing: string[] = [];
  for (let offset = 0; offset < paths.length; offset += 5) {
    const batch = paths.slice(offset, offset + 5);
    const objects = await Promise.all(batch.map((src) => assets.head(src.slice("/assets/".length))));
    for (const [index, asset] of objects.entries()) {
      if (!asset || asset.size === 0 || asset.customMetadata?.deleted_at) missing.push(batch[index]);
    }
  }
  return { status: missing.length ? "assets_missing" : "ready", missing };
}

// Invoked by the trailer's existing coordinator: manifest writes and lifecycle
// changes cannot interleave with verification.
export async function refreshDramaAssets(env: AppEnv, id: string) {
  const { drama_trailer: trailer } = await getDramaTrailer(env.DB, id);
  const { DRAMA_CONTENT_BUCKET: data, DRAMA_ASSET_BUCKET: assets } = env;
  if (!data || !assets) throw new ApiError(503, "DRAMA_ASSET_STORAGE_UNAVAILABLE", "Drama data and asset storage must be configured.");
  const image = await verify(data, assets, trailer.data_path.image, id, "image");
  const video = await verify(data, assets, trailer.data_path.video, id, "video");
  const is_asset_image = image.status === "ready";
  const is_asset_video = video.status === "ready";
  await env.DB.prepare(`UPDATE drama_trailers SET is_asset_image = ?, is_asset_video = ?
    WHERE drama_trailer_id = ? AND deleted_at IS NULL`).bind(Number(is_asset_image), Number(is_asset_video), id).run();
  return { drama_trailer_id: id, is_asset_image, is_asset_video, image, video };
}
