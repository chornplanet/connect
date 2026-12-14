import { ApiError, errorText, isUniqueConstraintError, zodErrorDetails } from "../lib/errors";
import { nowIso } from "../lib/http";
import { normalizeNameKey } from "../lib/name-key";
import {
  dramaContentInput, publicationTags, type DramaContent, type DramaContentIdentity,
  type DramaContentPatch, type DramaContentQuery,
} from "../schemas/drama-content.schema";

type Operation = "create" | "update" | "delete" | "restore";
type RecordContent = DramaContent & { id: number };
type TagField = "tags" | "tags_short" | "tags_mandatory";
type Row = Omit<RecordContent, TagField> & Record<TagField, string> & {
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  parent_deleted_at: string | null;
};

const from = "FROM drama_contents AS c JOIN drama_trailers AS t ON t.drama_trailer_id = c.drama_trailer_id";
const selected = `c.id, c.drama_trailer_id, c.language, c.quote, c.long_story, c.short_story, c.pinned_comment,
  c.tags, c.tags_short, c.tags_mandatory, c.version, c.created_at, c.updated_at, c.deleted_at,
  t.deleted_at AS parent_deleted_at`;
const identityWhere = "c.drama_trailer_id = ? AND c.language = ?";
const active = "c.deleted_at IS NULL AND t.deleted_at IS NULL";
const duplicateMessage = "Content already exists for this trailer and language. Read it with include_deleted before retrying.";

function fromRow(row: Row) {
  const { version, created_at, updated_at, deleted_at, parent_deleted_at, ...fields } = row;
  const drama_content: RecordContent = {
    ...fields,
    tags: JSON.parse(row.tags),
    tags_short: JSON.parse(row.tags_short),
    tags_mandatory: JSON.parse(row.tags_mandatory),
  };
  return {
    drama_content,
    meta: { version, created_at, updated_at, deleted_at, parent_deleted_at },
    publication_tags: publicationTags(drama_content),
  };
}

function searchKey(text: string) {
  return normalizeNameKey(text, "");
}

function values(content: DramaContent) {
  const { quote, long_story, short_story, pinned_comment, tags, tags_short, tags_mandatory } = content;
  return [
    quote, long_story, short_story, pinned_comment,
    JSON.stringify(tags), JSON.stringify(tags_short), JSON.stringify(tags_mandatory),
    [quote, long_story, short_story, pinned_comment, ...tags, ...tags_short, ...tags_mandatory].map(searchKey).join("\n"),
  ];
}

function select(db: D1Database, identity: DramaContentIdentity, includeDeleted: boolean) {
  return db.prepare(`SELECT ${selected} ${from} WHERE ${identityWhere}${includeDeleted ? "" : ` AND ${active}`}`)
    .bind(identity.drama_trailer_id, identity.language);
}

function notFound() {
  return new ApiError(404, "NOT_FOUND", "Drama content not found.");
}

function conflict(version: number) {
  return new ApiError(409, "VERSION_CONFLICT", "Record version does not match.", { current_version: version });
}

function invalidParent() {
  return new ApiError(400, "INVALID_DRAMA_TRAILER", "drama_trailer_id must reference an active Drama Trailer.");
}

function handleWriteError(error: unknown): never {
  const message = errorText(error);
  if (message.includes("DRAMA_CONTENT_PARENT_NOT_ACTIVE")) throw invalidParent();
  if (isUniqueConstraintError(error) && message.includes("drama_contents.drama_trailer_id, drama_contents.language")) {
    throw new ApiError(409, "DUPLICATE_DRAMA_CONTENT", duplicateMessage);
  }
  throw error;
}

export async function getDramaContent(db: D1Database, identity: DramaContentIdentity, includeDeleted = false) {
  const row = await select(db, identity, includeDeleted).first<Row>();
  if (!row) throw notFound();
  return fromRow(row);
}

export async function checkDuplicateDramaContent(db: D1Database, identity: DramaContentIdentity) {
  const { drama_trailer_id, language } = identity;
  const found = await db.prepare(`SELECT 1 FROM drama_contents AS c WHERE ${identityWhere}`)
    .bind(drama_trailer_id, language).first();
  return {
    drama_trailer_id, language, duplicate: found !== null,
    ...(found && { conflict: { code: "DUPLICATE_DRAMA_CONTENT" as const, message: duplicateMessage } }),
  };
}

function audit(
  db: D1Database, operation: Operation, content: DramaContent, timestamp: string,
  previous: RecordContent | null, changedFields: string[] | null,
) {
  return db.prepare(`INSERT INTO drama_content_change_log
      (drama_content_id, operation, version, snapshot, previous_snapshot, changed_fields, created_at)
    SELECT c.id, ?, c.version, json_set(?, '$.id', c.id), ?, ?, ?
    FROM drama_contents AS c WHERE ${identityWhere} AND changes() = 1`)
    .bind(operation, JSON.stringify(content), previous && JSON.stringify(previous),
      changedFields && JSON.stringify(changedFields), timestamp, content.drama_trailer_id, content.language);
}

export async function createDramaContent(db: D1Database, content: DramaContent) {
  const now = nowIso();
  try {
    const [, , result] = await db.batch<Row>([
      db.prepare(`INSERT INTO drama_contents (
        drama_trailer_id, language, quote, long_story, short_story, pinned_comment,
        tags, tags_short, tags_mandatory, search_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(content.drama_trailer_id, content.language, ...values(content), now, now),
      audit(db, "create", content, now, null, null),
      select(db, content, true),
    ]);
    return fromRow(result.results[0]);
  } catch (error) {
    handleWriteError(error);
  }
}

export async function changeDramaContent(
  db: D1Database, identity: DramaContentIdentity, expectedVersion: number,
  change: { operation: "update"; patch: DramaContentPatch } | { operation: "delete" | "restore" },
) {
  const { drama_content: previous, meta } = await getDramaContent(db, identity, true);
  const { operation } = change;
  if (meta.version !== expectedVersion) throw conflict(meta.version);
  if (operation !== "delete" && meta.parent_deleted_at !== null) throw invalidParent();
  if (operation === "restore" && meta.deleted_at === null) {
    throw new ApiError(409, "DRAMA_CONTENT_NOT_DELETED", "Drama content is already active.");
  }
  if (operation !== "restore" && meta.deleted_at !== null) throw notFound();

  const { id: _id, ...current } = previous;
  const next = operation === "update" ? { ...current, ...change.patch } : current;
  if (operation !== "delete") {
    const merged = dramaContentInput.safeParse(next);
    if (!merged.success) {
      throw new ApiError(400, "VALIDATION_ERROR", "Drama content validation failed.", zodErrorDetails(merged.error));
    }
  }
  const now = nowIso();
  const bindings = [now, identity.drama_trailer_id, identity.language, expectedVersion];
  const guard = `WHERE ${identityWhere} AND c.version = ?
    AND c.deleted_at IS ${operation === "restore" ? "NOT " : ""}NULL`;
  const write = operation === "update"
    ? db.prepare(`UPDATE drama_contents AS c SET quote = ?, long_story = ?, short_story = ?, pinned_comment = ?,
        tags = ?, tags_short = ?, tags_mandatory = ?, search_key = ?, updated_at = ?, version = version + 1 ${guard}`)
      .bind(...values(next), ...bindings)
    : db.prepare(`UPDATE drama_contents AS c SET deleted_at = ?, updated_at = ?, version = version + 1 ${guard}`)
      .bind(operation === "delete" ? now : null, ...bindings);
  const changedFields = operation === "update"
    ? (Object.keys(change.patch) as (keyof DramaContentPatch)[])
      .filter((key) => JSON.stringify(current[key]) !== JSON.stringify(next[key]))
    : ["deleted_at"];
  try {
    const [result, , selected] = await db.batch<Row>([
      write, audit(db, operation, next, now, previous, changedFields), select(db, identity, true),
    ]);
    const row = selected.results[0];
    if (!row) throw notFound();
    if (result.meta.changes !== 1) throw conflict(row.version);
    return fromRow(row);
  } catch (error) {
    handleWriteError(error);
  }
}

export async function listDramaContents(db: D1Database, query: DramaContentQuery) {
  const conditions = [query.include_deleted ? "1 = 1" : active];
  const bindings: string[] = [];
  for (const field of ["drama_trailer_id", "language"] as const) {
    const value = query[field];
    if (value === undefined) continue;
    conditions.push(`c.${field} = ?`);
    bindings.push(value);
  }
  if ("q" in query) {
    conditions.push("instr(c.search_key, ?) > 0");
    bindings.push(searchKey(query.q));
  }
  const scope = `${from} WHERE ${conditions.join(" AND ")}`;
  const direction = query.order === "desc" ? "DESC" : "ASC";
  const { page, limit } = query;
  const [count, rows] = await db.batch<Row | { total: number }>([
    db.prepare(`SELECT COUNT(*) AS total ${scope}`).bind(...bindings),
    db.prepare(`SELECT ${selected} ${scope} ORDER BY c.${query.sort} ${direction}, c.id ${direction} LIMIT ? OFFSET ?`)
      .bind(...bindings, limit, (page - 1) * limit),
  ]);
  const total = (count.results[0] as { total: number }).total;
  return {
    data: (rows.results as Row[]).map(fromRow),
    pagination: { page, limit, total, total_pages: Math.ceil(total / limit) },
    ...("q" in query ? { query: { q: query.q } } : {}),
  };
}

export async function getDramaContentStatistics(db: D1Database) {
  const [totals, languages, coverage] = await db.batch<Record<string, number | string>>([
    db.prepare(`SELECT COUNT(*) AS total, COUNT(c.deleted_at) AS deleted,
      COUNT(*) FILTER (WHERE ${active}) AS active,
      COUNT(*) FILTER (WHERE c.deleted_at IS NULL AND t.deleted_at IS NOT NULL) AS hidden_by_deleted_parent ${from}`),
    db.prepare(`SELECT c.language, COUNT(*) AS count ${from} WHERE ${active} GROUP BY c.language ORDER BY c.language`),
    db.prepare(`WITH per_trailer AS (
      SELECT COUNT(c.id) AS content_count,
        COUNT(c.id) FILTER (WHERE c.language = 'th') AS thai,
        COUNT(c.id) FILTER (WHERE c.language = 'en') AS english
      FROM drama_trailers AS t LEFT JOIN drama_contents AS c
        ON c.drama_trailer_id = t.drama_trailer_id AND c.deleted_at IS NULL
      WHERE t.deleted_at IS NULL GROUP BY t.drama_trailer_id
    )
    SELECT COUNT(*) FILTER (WHERE content_count > 0) AS trailers_with_content,
      COUNT(*) FILTER (WHERE thai > 0) AS trailers_with_thai_content,
      COUNT(*) FILTER (WHERE english > 0) AS trailers_with_english_content,
      COUNT(*) FILTER (WHERE thai > 0 AND english > 0) AS trailers_with_both_languages,
      COUNT(*) FILTER (WHERE content_count = 0) AS active_trailers_without_content
    FROM per_trailer`),
  ]);
  return { ...totals.results[0], by_language: languages.results, coverage: coverage.results[0] };
}
