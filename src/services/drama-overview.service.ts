import { ApiError } from "../lib/errors";
import type { AppEnv } from "../types/env";
import type { DramaTrailerDataPath } from "./drama-trailer.service";

export const dramaOverviewKey = "drama/overview.json";
export const dramaOverviewId = "the-world-of-drama";

type Store = Pick<AppEnv, "DB"> & {
  DRAMA_CONTENT_BUCKET?: Pick<R2Bucket, "head" | "put">;
};
type OverviewRow = { year: number } & (
  | { drama_trailer_id: string; data_path: string }
  | { drama_trailer_id: null; data_path: null }
);
type OverviewYear = {
  id: string;
  data_path: ReturnType<typeof pagePaths>;
  active_trailers: { drama_trailer_id: string; data_path: DramaTrailerDataPath }[];
};

function pagePaths(id: string) {
  return { th: `/drama/${id}/th.json`, en: `/drama/${id}/en.json` };
}

export async function regenerateDramaOverview(env: Store) {
  const storage = env.DRAMA_CONTENT_BUCKET;
  if (!storage) {
    throw new ApiError(503, "DRAMA_OVERVIEW_STORAGE_UNAVAILABLE", "Drama overview storage is not configured.");
  }

  const previous = await storage.head(dramaOverviewKey);
  const { results } = await env.DB.prepare(`
    WITH years AS (SELECT DISTINCT year FROM drama_trailers WHERE deleted_at IS NULL)
    SELECT years.year, trailer.drama_trailer_id, trailer.data_path
    FROM years
    LEFT JOIN drama_trailers AS trailer
      ON trailer.year = years.year AND trailer.deleted_at IS NULL
      AND trailer.is_cdn_data = 1 AND trailer.is_asset_image = 1 AND trailer.is_asset_video = 1
    ORDER BY years.year DESC, trailer.id ASC
  `).all<OverviewRow>();

  const years = new Map<number, OverviewYear>();
  for (const row of results) {
    let year = years.get(row.year);
    if (!year) {
      const id = `life-story-${row.year + 543}`;
      year = { id, data_path: pagePaths(id), active_trailers: [] };
      years.set(row.year, year);
    }
    if (row.drama_trailer_id !== null) {
      year.active_trailers.push({
        drama_trailer_id: row.drama_trailer_id,
        data_path: JSON.parse(row.data_path) as DramaTrailerDataPath,
      });
    }
  }

  const document = { id: dramaOverviewId, data_path: pagePaths(dramaOverviewId), years: [...years.values()] };
  const saved = await storage.put(dramaOverviewKey, `${JSON.stringify(document, null, 2)}\n`, {
    onlyIf: previous ? { etagMatches: previous.etag } : new Headers({ "If-None-Match": "*" }),
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
  if (!saved) {
    throw new ApiError(409, "ETAG_CONFLICT", "Drama overview changed during regeneration. Retry the request.");
  }

  const included = results.flatMap((row) => row.drama_trailer_id === null ? [] : [[row.drama_trailer_id, row.year]]);
  await env.DB.prepare(`
    WITH included AS (
      SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS year FROM json_each(?)
    ), publication AS (
      SELECT t.id, (t.deleted_at IS NULL AND t.is_cdn_data = 1
        AND t.is_asset_image = 1 AND t.is_asset_video = 1 AND included.id IS NOT NULL) AS published
      FROM drama_trailers AS t
      LEFT JOIN included ON included.id = t.drama_trailer_id AND included.year = t.year
    )
    UPDATE drama_trailers SET is_published = publication.published
    FROM publication WHERE drama_trailers.id = publication.id AND is_published <> publication.published
  `).bind(JSON.stringify(included)).run();

  return { document, meta: { object_key: saved.key, etag: saved.etag } };
}
