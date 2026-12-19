import { ApiError, errorText, isApiError, isUniqueConstraintError, zodErrorDetails } from "../lib/errors";
import { nowIso } from "../lib/http";
import { normalizeNameKey } from "../lib/name-key";
import {
  dramaTrailerInput,
  type DramaTrailer,
  type DramaTrailerInput,
  type DramaTrailerList,
  type DramaTrailerPatch,
  type DramaTrailerSearch,
} from "../schemas/drama-trailer.schema";
import { getSong } from "./song.service";

type Operation = "create" | "update" | "delete" | "restore";
export type DramaTrailerDataPath = { th: string; en: string; story: string; image: string; video: string };
type Trailer = DramaTrailer & { id: number; data_path: DramaTrailerDataPath; category: string; sub_category: string };
type JsonField = "original_news_source" | "people_id" | "lead_character_role" | "genre" | "storyboard" | "soundtrack" | "data_path";
type Flag = "is_youtube" | "is_tiktok" | "is_web";
type Readiness = "is_cdn_data" | "is_asset_image" | "is_asset_video" | "is_base_png" | "is_created_webp_open_graph";
type Row = Omit<Trailer, JsonField | Flag> & Record<JsonField, string> & Record<Flag | Readiness, number> & {
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  search_key: string;
};

export const dramaTrailerTaxonomyScope = `FROM drama_trailers AS t
  JOIN content_categories AS c ON c.content_id = t.content_id
  JOIN content_subcategories AS s ON s.content_id = t.content_id AND s.sub_category_id = t.sub_category_id`;

const selected = `t.id, t.drama_trailer_id, t.parent_id, t.ep, t.title_th, t.title_en, t.year, t.month, t.original_news_source,
  t.content_id, t.sub_category_id, c.short AS category, s.sub_category, t.genre, t.inspiration, t.plot, t.storyboard, t.concluding_remarks,
  t.soundtrack, t.status, t.is_youtube, t.is_tiktok, t.is_web, t.is_cdn_data,
  t.is_asset_image, t.is_asset_video, t.is_base_png, t.is_created_webp_open_graph,
  t.version, t.created_at, t.updated_at, t.deleted_at, t.search_key, t.publish_date,
  (SELECT json_group_array(people_id ORDER BY position) FROM drama_trailer_people
   WHERE drama_trailer_id = t.drama_trailer_id) AS people_id, t.lead_character_role, t.data_path`;

function fromRow(row: Row) {
  const { version, created_at, updated_at, deleted_at, search_key: _searchKey, ...trailer } = row;
  return {
    drama_trailer: {
      ...trailer,
      original_news_source: JSON.parse(row.original_news_source) as Trailer["original_news_source"],
      people_id: JSON.parse(row.people_id) as Trailer["people_id"],
      lead_character_role: JSON.parse(row.lead_character_role) as Trailer["lead_character_role"],
      genre: JSON.parse(row.genre) as Trailer["genre"],
      storyboard: JSON.parse(row.storyboard) as Trailer["storyboard"],
      soundtrack: JSON.parse(row.soundtrack) as Trailer["soundtrack"],
      data_path: JSON.parse(row.data_path) as DramaTrailerDataPath,
      is_youtube: Boolean(row.is_youtube),
      is_tiktok: Boolean(row.is_tiktok),
      is_web: Boolean(row.is_web),
      is_cdn_data: Boolean(row.is_cdn_data),
      is_asset_image: Boolean(row.is_asset_image),
      is_asset_video: Boolean(row.is_asset_video),
      is_base_png: Boolean(row.is_base_png),
      is_created_webp_open_graph: Boolean(row.is_created_webp_open_graph),
    },
    meta: { version, created_at, updated_at, deleted_at },
  };
}

function searchKey(value: string) {
  return normalizeNameKey(value, "");
}

function columns(trailer: DramaTrailerInput & { ep?: number }, previousSearchKey = "") {
  const {
    title_th, title_en, original_news_source, inspiration, plot,
    drama_trailer_id, people_id: _cast, parent_id: _parent, ep: _ep, ...fields
  } = trailer;
  // Keep the two legacy label terms at their existing positions after edits.
  const [, , , legacyCategory = "", legacySubcategory = ""] = previousSearchKey.split("\n");
  return {
    ...fields, title_th, title_en, inspiration, plot,
    original_news_source: JSON.stringify(original_news_source),
    lead_character_role: JSON.stringify(trailer.lead_character_role),
    genre: JSON.stringify(trailer.genre),
    storyboard: JSON.stringify(trailer.storyboard),
    soundtrack: JSON.stringify(trailer.soundtrack),
    is_youtube: Number(trailer.is_youtube),
    is_tiktok: Number(trailer.is_tiktok),
    is_web: Number(trailer.is_web),
    title_th_key: searchKey(title_th),
    title_en_key: searchKey(title_en),
    search_key: [title_th, title_en, drama_trailer_id, legacyCategory, legacySubcategory, original_news_source.news_summary,
      inspiration, plot].map(searchKey).join("\n"),
  };
}

function selectTrailer(db: D1Database, id: string) {
  return db.prepare(`SELECT ${selected} ${dramaTrailerTaxonomyScope} WHERE t.drama_trailer_id = ?`).bind(id);
}

function notFound() {
  return new ApiError(404, "NOT_FOUND", "Drama trailer not found.");
}

function conflict(version: number) {
  return new ApiError(409, "VERSION_CONFLICT", "Record version does not match.", { current_version: version });
}

function duplicateId() {
  return new ApiError(409, "DUPLICATE_DRAMA_TRAILER_ID", "drama_trailer_id already exists.");
}

function invalidSong() {
  return new ApiError(400, "INVALID_SONG", "soundtrack.song_id must reference an active song.");
}

function invalidParent() {
  return new ApiError(400, "INVALID_PARENT_TRAILER", "parent_id must reference an existing active Drama Trailer, or this trailer's own drama_trailer_id for a root trailer.");
}

function handleWriteError(error: unknown): never {
  const message = errorText(error);
  if (message.includes("DRAMA_CAST_INELIGIBLE")) {
    throw new ApiError(400, "INVALID_DRAMA_CAST", "Each people_id must reference an active person assigned to Drama.");
  }
  if (message.includes("DRAMA_SONG_INACTIVE")) throw invalidSong();
  if (message.includes("DRAMA_PARENT_INACTIVE")) throw invalidParent();
  if (message.includes("INVALID_CONTENT_CATEGORY")) {
    throw new ApiError(400, "INVALID_CONTENT_CATEGORY", "content_id must refer to an active category.");
  }
  if (message.includes("INVALID_CONTENT_SUBCATEGORY")) {
    throw new ApiError(400, "INVALID_CONTENT_SUBCATEGORY", "sub_category_id must refer to an active subcategory of content_id.");
  }
  if (message.includes("DRAMA_LEAD_ROLE_REQUIRED")) {
    throw new ApiError(400, "INVALID_LEAD_CHARACTER_ROLE", "lead_character_role must include Thai and English text.");
  }
  if (isUniqueConstraintError(error) && message.includes("drama_trailers.drama_trailer_id")) throw duplicateId();
  throw error;
}

async function validateSong(db: D1Database, songId: string | null) {
  if (songId === null) return;
  try {
    await getSong(db, songId);
  } catch (error) {
    if (isApiError(error) && error.status === 404) throw invalidSong();
    throw error;
  }
}

async function validateParent(db: D1Database, trailer: DramaTrailerInput) {
  if (trailer.parent_id === null || trailer.parent_id === trailer.drama_trailer_id) return;
  const parent = await db.prepare(
    "SELECT 1 FROM drama_trailers WHERE drama_trailer_id = ? AND deleted_at IS NULL",
  ).bind(trailer.parent_id).first();
  if (!parent) throw invalidParent();
}

export async function getDramaTrailer(db: D1Database, id: string, includeDeleted = false) {
  const row = await selectTrailer(db, id).first<Row>();
  if (!row || (!includeDeleted && row.deleted_at !== null)) throw notFound();
  return fromRow(row);
}

export async function checkDuplicateDramaTrailer(db: D1Database, id: string) {
  const found = await db.prepare("SELECT 1 FROM drama_trailers WHERE drama_trailer_id = ?").bind(id).first();
  const { code, message } = duplicateId();
  return { drama_trailer_id: id, duplicate: found !== null, ...(found && { conflict: { code, message } }) };
}

function insertCast(db: D1Database, trailer: DramaTrailerInput, expectedVersion?: number) {
  const guard = expectedVersion === undefined ? "" : "AND version = ? AND deleted_at IS NULL";
  return db.prepare(
    `INSERT INTO drama_trailer_people (drama_trailer_id, people_id, position)
     SELECT drama_trailer_id, cast_entry.value, cast_entry.key + 1
     FROM drama_trailers, json_each(?) AS cast_entry WHERE drama_trailer_id = ? ${guard}`,
  ).bind(JSON.stringify(trailer.people_id), trailer.drama_trailer_id,
    ...(expectedVersion === undefined ? [] : [expectedVersion]));
}

function audit(
  db: D1Database, operation: Operation, trailer: DramaTrailerInput | DramaTrailer, timestamp: string,
  previous: Trailer | null, changedFields: string[] | null,
) {
  const guard = operation === "create" ? "" : "AND changes() = 1";
  return db.prepare(
    `INSERT INTO drama_trailer_change_log
       (drama_trailer_id, operation, version, snapshot, previous_snapshot, changed_fields, created_at)
     SELECT t.drama_trailer_id, ?, t.version,
       json_set(?, '$.id', t.id, '$.data_path', json(t.data_path), '$.ep', t.ep, '$.category', c.short, '$.sub_category', s.sub_category),
       ?, ?, ?
     ${dramaTrailerTaxonomyScope} WHERE t.drama_trailer_id = ? ${guard}`,
  ).bind(operation, JSON.stringify(trailer), previous && JSON.stringify(previous),
    changedFields && JSON.stringify(changedFields), timestamp, trailer.drama_trailer_id);
}

export async function createDramaTrailer(db: D1Database, trailer: DramaTrailerInput) {
  await validateSong(db, trailer.soundtrack.song_id);
  await validateParent(db, trailer);
  const now = nowIso();
  const normalized: DramaTrailer = {
    ...trailer,
    parent_id: trailer.parent_id ?? trailer.drama_trailer_id,
    ep: 1,
  };
  const stored = columns(normalized);
  const keys = Object.keys(stored);
  try {
    const [, , , result] = await db.batch<Row>([
      db.prepare(
        `INSERT INTO drama_trailers (drama_trailer_id, ${keys.join(", ")}, parent_id, ep, created_at, updated_at)
         SELECT ?, ${keys.map(() => "?").join(", ")}, ?,
           CASE WHEN ? = ? THEN 1
             ELSE COALESCE((
               SELECT MAX(ep) FROM drama_trailers WHERE parent_id = ? OR drama_trailer_id = ?
             ), 0) + 1
           END,
           ?, ?`,
      ).bind(
        trailer.drama_trailer_id,
        ...Object.values(stored),
        normalized.parent_id,
        normalized.parent_id, normalized.drama_trailer_id,
        normalized.parent_id, normalized.parent_id,
        now, now,
      ),
      insertCast(db, normalized),
      audit(db, "create", normalized, now, null, null),
      selectTrailer(db, trailer.drama_trailer_id),
    ]);
    return fromRow(result.results[0]);
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      const existing = await db.prepare("SELECT 1 FROM drama_trailers WHERE drama_trailer_id = ?")
        .bind(trailer.drama_trailer_id).first();
      if (existing) throw duplicateId();
    }
    handleWriteError(error);
  }
}

export async function changeDramaTrailer(
  db: D1Database, id: string, expectedVersion: number,
  change: { operation: "update"; patch: DramaTrailerPatch } | { operation: "delete" | "restore" },
) {
  const row = await selectTrailer(db, id).first<Row>();
  if (!row) throw notFound();
  const { drama_trailer: previous, meta } = fromRow(row);
  const { operation } = change;
  if (meta.version !== expectedVersion) throw conflict(meta.version);
  if (operation === "restore" && meta.deleted_at === null) {
    throw new ApiError(409, "DRAMA_TRAILER_NOT_DELETED", "Drama trailer is already active.");
  }
  if (operation !== "restore" && meta.deleted_at !== null) throw notFound();

  const { id: _id, data_path: _dataPath, category, sub_category, is_cdn_data: _cdnData,
    is_asset_image: _imageReady, is_asset_video: _videoReady,
    is_base_png: _basePng, is_created_webp_open_graph: _webpReady, ep: previousEpisode, ...current } = previous;
  const merged = dramaTrailerInput.safeParse(operation === "update" ? { ...current, ...change.patch } : current);
  if (!merged.success) {
    throw new ApiError(400, "VALIDATION_ERROR", "Trailer validation failed.", zodErrorDetails(merged.error));
  }
  const next: DramaTrailer = { ...merged.data, parent_id: previous.parent_id, ep: previousEpisode };
  if (operation !== "delete") await validateSong(db, next.soundtrack.song_id);
  const now = nowIso();
  const activeGuard = "drama_trailer_id = ? AND version = ? AND deleted_at IS NULL";
  const statements: D1PreparedStatement[] = [];
  // The cast writes use the same optimistic guard as the parent write. D1
  // executes the whole batch in one transaction, so a stale version changes neither.
  if (operation === "update" && change.patch.people_id !== undefined) {
    statements.push(
      db.prepare(`DELETE FROM drama_trailer_people WHERE drama_trailer_id IN (
        SELECT drama_trailer_id FROM drama_trailers WHERE ${activeGuard}
      )`).bind(id, expectedVersion),
      insertCast(db, next, expectedVersion),
    );
  }
  const writeIndex = statements.length;
  if (operation === "update") {
    const stored = columns(next, row.search_key);
    const assignments = Object.keys(stored).map((field) => `${field} = ?`).join(", ");
    const readiness = next.year === current.year ? "" :
      ", is_asset_image = 0, is_asset_video = 0, is_base_png = 0, is_created_webp_open_graph = 0";
    statements.push(db.prepare(`UPDATE drama_trailers SET ${assignments}${readiness}, updated_at = ?, version = version + 1
      WHERE ${activeGuard}`).bind(...Object.values(stored), now, id, expectedVersion));
  } else {
    statements.push(db.prepare(`UPDATE drama_trailers SET deleted_at = ?, updated_at = ?, version = version + 1,
        is_cdn_data = 0, is_asset_image = 0, is_asset_video = 0
        WHERE drama_trailer_id = ? AND version = ?
        AND deleted_at IS ${operation === "restore" ? "NOT " : ""}NULL`)
      .bind(operation === "delete" ? now : null, now, id, expectedVersion));
  }
  const changedFields = operation === "update"
    ? (Object.keys(change.patch) as (keyof DramaTrailerPatch)[])
      .filter((field) => JSON.stringify(current[field]) !== JSON.stringify(next[field]))
    : ["deleted_at"];
  statements.push(audit(db, operation, next, now, {
    ...current, category, sub_category, ep: previousEpisode, id: _id, data_path: _dataPath,
  }, changedFields), selectTrailer(db, id));

  try {
    const results = await db.batch<Row>(statements);
    const saved = results.at(-1)?.results[0];
    if (!saved) throw notFound();
    if (results[writeIndex].meta.changes !== 1) throw conflict(saved.version);
    return fromRow(saved);
  } catch (error) {
    handleWriteError(error);
  }
}

export async function listDramaTrailers(db: D1Database, query: DramaTrailerList | DramaTrailerSearch) {
  const conditions = [query.include_deleted ? "1 = 1" : "t.deleted_at IS NULL"];
  const bindings: Array<number | string> = [];
  for (const field of ["year", "month", "content_id", "sub_category_id", "status", "is_youtube", "is_tiktok", "is_web"] as const) {
    const value = query[field];
    if (value === undefined) continue;
    conditions.push(`t.${field} = ?`);
    bindings.push(typeof value === "boolean" ? Number(value) : value);
  }
  if (query.genre !== undefined) {
    conditions.push("EXISTS (SELECT 1 FROM json_each(t.genre) WHERE value = ?)");
    bindings.push(query.genre);
  }
  if (query.people_id !== undefined) {
    conditions.push(`EXISTS (SELECT 1 FROM drama_trailer_people AS cp
      WHERE cp.drama_trailer_id = t.drama_trailer_id AND cp.people_id = ?)`);
    bindings.push(query.people_id);
  }
  if ("q" in query) {
    bindings.push(searchKey(query.q));
    const term = `?${bindings.length}`;
    conditions.push(`(instr(t.search_key, ${term}) > 0 OR instr(t.content_id, ${term}) > 0 OR instr(t.sub_category_id, ${term}) > 0
      OR instr(lower(c.short), ${term}) > 0 OR instr(lower(s.sub_category), ${term}) > 0)`);
  }
  const scope = `${dramaTrailerTaxonomyScope} WHERE ${conditions.join(" AND ")}`;
  const sort = query.sort === "title_th" || query.sort === "title_en" ? `${query.sort}_key` : query.sort;
  const direction = query.order === "desc" ? "DESC" : "ASC";
  const { page, limit } = query;
  const [count, rows] = await db.batch<Row | { total: number }>([
    db.prepare(`SELECT COUNT(*) AS total ${scope}`).bind(...bindings),
    db.prepare(`SELECT ${selected} ${scope} ORDER BY t.${sort} ${direction}, t.id ${direction} LIMIT ? OFFSET ?`)
      .bind(...bindings, limit, (page - 1) * limit),
  ]);
  const total = (count.results[0] as { total: number }).total;
  return {
    data: (rows.results as Row[]).map(fromRow),
    pagination: { page, limit, total, total_pages: Math.ceil(total / limit) },
    ...("q" in query ? { query: { q: query.q } } : {}),
  };
}

export async function getDramaTrailerStatistics(db: D1Database) {
  const group = (field: "year" | "month" | "status") => db.prepare(
    `SELECT ${field}, COUNT(*) AS count FROM drama_trailers WHERE deleted_at IS NULL GROUP BY ${field} ORDER BY ${field}`,
  );
  const [totals, channels, years, months, categories, subCategories, statuses] = await db.batch<Record<string, number | string>>([
    db.prepare("SELECT COUNT(*) AS total, COUNT(deleted_at) AS deleted, COUNT(*) - COUNT(deleted_at) AS active FROM drama_trailers"),
    db.prepare(`SELECT
      COUNT(*) FILTER (WHERE is_youtube = 1) AS youtube,
      COUNT(*) FILTER (WHERE is_tiktok = 1) AS tiktok,
      COUNT(*) FILTER (WHERE is_web = 1) AS web,
      COUNT(*) FILTER (WHERE is_youtube + is_tiktok + is_web > 0) AS any_channel,
      COUNT(*) FILTER (WHERE is_youtube + is_tiktok + is_web = 3) AS all_channels,
      COUNT(*) FILTER (WHERE is_youtube + is_tiktok + is_web = 0) AS no_channel
      FROM drama_trailers WHERE deleted_at IS NULL`),
    group("year"), group("month"),
    db.prepare(`SELECT t.content_id, c.short AS category, COUNT(*) AS count
      ${dramaTrailerTaxonomyScope} WHERE t.deleted_at IS NULL GROUP BY t.content_id ORDER BY category, t.content_id`),
    db.prepare(`SELECT t.content_id, t.sub_category_id, s.sub_category, COUNT(*) AS count
      ${dramaTrailerTaxonomyScope} WHERE t.deleted_at IS NULL
      GROUP BY t.content_id, t.sub_category_id ORDER BY s.sub_category, t.content_id, t.sub_category_id`),
    group("status"),
  ]);
  return {
    ...totals.results[0],
    by_year: years.results,
    by_month: months.results,
    by_category: categories.results,
    by_sub_category: subCategories.results,
    by_status: statuses.results,
    publication: channels.results[0],
  };
}
