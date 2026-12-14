import { ApiError, errorText, isUniqueConstraintError } from "../lib/errors";
import { nowIso } from "../lib/http";
import { rowToSongRecord, songNameKey, songValues } from "../lib/song";
import type { Song, SongDuplicate, SongList, SongPatch, SongSearch } from "../schemas/song.schema";
import type { SongOperation, SongRow } from "../types/songs";

function songNotFound() {
  return new ApiError(404, "NOT_FOUND", "Song not found.");
}

function versionConflict(version: number) {
  return new ApiError(409, "VERSION_CONFLICT", "Record version does not match.", {
    current_version: version,
  });
}

function duplicateId() {
  return new ApiError(409, "DUPLICATE_SONG_ID", "song_id already exists.");
}

function duplicateName() {
  return new ApiError(409, "DUPLICATE_SONG_NAME", "An active song with this name already exists for this artist.");
}

function songWriteError(error: unknown): never {
  const message = errorText(error);
  if (message.includes("SONG_ARTIST_NOT_ACTIVE")) {
    throw new ApiError(400, "INVALID_ARTIST", "people_id must refer to an active person.");
  }
  if (isUniqueConstraintError(error)) {
    if (message.includes("songs.song_id")) throw duplicateId();
    if (message.includes("songs.song_name_key") || message.includes("idx_songs_artist_name_active")) {
      throw duplicateName();
    }
  }
  throw error;
}

function selectSong(db: D1Database, songId: string) {
  return db.prepare("SELECT * FROM songs WHERE song_id = ?").bind(songId);
}

export async function getSong(db: D1Database, songId: string, includeDeleted = false) {
  const row = await selectSong(db, songId).first<SongRow>();
  if (!row || (!includeDeleted && row.deleted_at !== null)) throw songNotFound();
  return rowToSongRecord(row);
}

export async function checkDuplicateSong(db: D1Database, candidate: SongDuplicate) {
  const exclude = candidate.exclude_song_id ?? null;
  const [id, name] = await db.batch([
    db.prepare("SELECT 1 FROM songs WHERE song_id = ? AND song_id IS NOT ?")
      .bind(candidate.song_id, exclude),
    db.prepare(`SELECT song_id FROM songs
                WHERE people_id = ? AND song_name_key = ? AND deleted_at IS NULL AND song_id IS NOT ?`)
      .bind(candidate.people_id, songNameKey(candidate.song_name), exclude),
  ]);
  const conflict = id.results.length ? duplicateId() : name.results.length ? duplicateName() : null;
  return {
    song_id: candidate.song_id,
    duplicate: conflict !== null,
    ...(conflict ? { conflict: { code: conflict.code, message: conflict.message } } : {}),
  };
}

function logSongChange(
  db: D1Database,
  song: Song,
  operation: SongOperation,
  version: number,
  timestamp: string,
  previous: Song | null,
  changed: string[] | null,
) {
  return db.prepare(
    `INSERT INTO song_change_log (song_id, operation, version, snapshot, previous_snapshot, changed_fields, created_at)
     SELECT song_id, ?, version, ?, ?, ?, ?
     FROM songs WHERE song_id = ? AND version = ? AND changes() = 1`,
  ).bind(operation, JSON.stringify(song), previous && JSON.stringify(previous),
    changed && JSON.stringify(changed), timestamp, song.song_id, version);
}

export async function createSong(db: D1Database, song: Song) {
  const now = nowIso();
  try {
    const [, , result] = await db.batch<SongRow>([
      db.prepare(
        `INSERT INTO songs (
           song_id, people_id, song_name, song_name_key, language, genre, versions, format,
           duration_seconds, theme, mood, rhythm, lyrics, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(song.song_id, ...songValues(song), now, now),
      logSongChange(db, song, "create", 1, now, null, null),
      selectSong(db, song.song_id),
    ]);
    return rowToSongRecord(result.results[0]);
  } catch (error) {
    songWriteError(error);
  }
}

export async function changeSong(
  db: D1Database,
  songId: string,
  expectedVersion: number,
  change: { operation: "update"; patch: SongPatch } | { operation: "delete" | "restore" },
) {
  const { song: current, meta } = await getSong(db, songId, true);
  const { operation } = change;
  if (meta.version !== expectedVersion) throw versionConflict(meta.version);
  if (operation === "restore") {
    if (meta.deleted_at === null) throw new ApiError(409, "SONG_NOT_DELETED", "Song is already active.");
  } else if (meta.deleted_at !== null) {
    throw songNotFound();
  }

  const now = nowIso();
  const next = operation === "update" ? { ...current, ...change.patch } : current;
  const changed = operation === "update"
    ? (Object.keys(change.patch) as Array<keyof SongPatch>).filter(
      (key) => JSON.stringify(next[key]) !== JSON.stringify(current[key]),
    )
    : ["deleted_at"];
  const update = operation === "update"
    ? db.prepare(
      `UPDATE songs SET people_id = ?, song_name = ?, song_name_key = ?, language = ?, genre = ?,
         versions = ?, format = ?, duration_seconds = ?, theme = ?, mood = ?, rhythm = ?, lyrics = ?,
         updated_at = ?, version = version + 1
       WHERE song_id = ? AND version = ? AND deleted_at IS NULL`,
    ).bind(...songValues(next), now, songId, expectedVersion)
    : db.prepare(
      `UPDATE songs SET deleted_at = ?, updated_at = ?, version = version + 1
       WHERE song_id = ? AND version = ?
         AND ${operation === "restore" ? "deleted_at IS NOT NULL" : "deleted_at IS NULL"}`,
    ).bind(operation === "delete" ? now : null, now, songId, expectedVersion);

  try {
    const [write, , result] = await db.batch<SongRow>([
      update,
      logSongChange(db, next, operation, expectedVersion + 1, now, current, changed),
      selectSong(db, songId),
    ]);
    const row = result.results[0];
    if (!row) throw songNotFound();
    if (write.meta.changes !== 1) throw versionConflict(row.version);
    return rowToSongRecord(row);
  } catch (error) {
    songWriteError(error);
  }
}

function stateCondition(status: SongList["status"]) {
  if (status === "all") return "1 = 1";
  return status === "deleted" ? "s.deleted_at IS NOT NULL" : "s.deleted_at IS NULL";
}

async function querySongs(
  db: D1Database,
  page: number,
  limit: number,
  from: string,
  where: string[],
  bindings: Array<string | number>,
  orderBy: string,
) {
  const scope = `${from} WHERE ${where.join(" AND ")}`;
  const [count, rows] = await db.batch<{ total: number } | SongRow>([
    db.prepare(`SELECT COUNT(*) AS total ${scope}`).bind(...bindings),
    db.prepare(`SELECT s.* ${scope} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
      .bind(...bindings, limit, (page - 1) * limit),
  ]);
  const total = (count.results[0] as { total: number }).total;
  return {
    data: (rows.results as SongRow[]).map(rowToSongRecord),
    pagination: { page, limit, total, total_pages: Math.ceil(total / limit) },
  };
}

export function listSongs(db: D1Database, query: SongList) {
  const conditions = [stateCondition(query.status)];
  const bindings: Array<string | number> = [];
  for (const key of ["people_id", "language", "format"] as const) {
    const value = query[key];
    if (value === undefined) continue;
    conditions.push(`s.${key} = ?`);
    bindings.push(value);
  }
  for (const key of ["genre", "versions", "mood"] as const) {
    const value = query[key];
    if (value === undefined) continue;
    conditions.push(`EXISTS (SELECT 1 FROM json_each(s.${key}) WHERE value = ?)`);
    bindings.push(value);
  }
  if (query.min_duration !== undefined) {
    conditions.push("s.duration_seconds >= ?");
    bindings.push(query.min_duration);
  }
  if (query.max_duration !== undefined) {
    conditions.push("s.duration_seconds <= ?");
    bindings.push(query.max_duration);
  }
  const column = query.sort === "song_name" ? "song_name_key" : query.sort;
  const direction = query.order === "desc" ? "DESC" : "ASC";
  return querySongs(db, query.page, query.limit, "FROM songs s", conditions, bindings,
    `s.${column} ${direction}, s.id ${direction}`);
}

export async function searchSongs(db: D1Database, query: SongSearch) {
  const term = songNameKey(query.q);
  const result = await querySongs(
    db, query.page, query.limit, "FROM songs s JOIN population p ON p.people_id = s.people_id",
    [stateCondition(query.status), `(
      instr(s.song_name_key, ?1) > 0 OR instr(s.song_id, ?1) > 0 OR instr(s.people_id, ?1) > 0
      OR instr(p.th_name_key, ?1) > 0 OR instr(p.en_name_key, ?1) > 0
    )`],
    [term], "s.id ASC",
  );
  return { ...result, query: { q: query.q } };
}

export async function getSongStatistics(db: D1Database) {
  const active = "WHERE deleted_at IS NULL";
  const group = (field: "people_id" | "language" | "format") => db.prepare(
    `SELECT ${field}, COUNT(*) AS count FROM songs ${active} GROUP BY ${field} ORDER BY ${field}`,
  );
  const groupArray = (field: "genre" | "mood") => db.prepare(
    `SELECT category.value AS ${field}, COUNT(DISTINCT songs.id) AS count
     FROM songs, json_each(songs.${field}) AS category ${active}
     GROUP BY category.value ORDER BY category.value`,
  );
  const [totals, summary, artists, languages, genres, formats, moods] = await db.batch<Record<string, number | string | null>>([
    db.prepare("SELECT COUNT(*) AS total, COUNT(deleted_at) AS deleted FROM songs"),
    db.prepare(
      `SELECT COUNT(*) AS active, COUNT(DISTINCT people_id) AS unique_artists,
              COALESCE(SUM(json_array_length(versions)), 0) AS version_entries,
              MIN(duration_seconds) AS min, MAX(duration_seconds) AS max,
              ROUND(AVG(duration_seconds), 1) AS average
       FROM songs ${active}`,
    ),
    group("people_id"), group("language"), groupArray("genre"), group("format"), groupArray("mood"),
  ]);
  const { active: activeCount, unique_artists, version_entries, min, max, average } = summary.results[0];
  return {
    ...totals.results[0],
    active: activeCount,
    unique_artists,
    version_entries,
    by_artist: artists.results,
    by_language: languages.results,
    by_genre: genres.results,
    by_format: formats.results,
    by_mood: moods.results,
    duration: { min, max, average },
  };
}
