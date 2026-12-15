import { ApiError, errorText, isUniqueConstraintError } from "../lib/errors";
import { nowIso } from "../lib/http";
import type { DramaPageIdentity, DramaPageList } from "../schemas/drama-page.schema";

type Row = {
  id: number;
  drama_id: string;
  data_path: string;
  is_cdn: number;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

function fromRow(row: Row) {
  const { id, drama_id, data_path, is_cdn, version, created_at, updated_at, deleted_at } = row;
  return {
    drama: { id, drama_id, data_path: JSON.parse(data_path) as Record<DramaPageIdentity["language"], string>, is_cdn: Boolean(is_cdn) },
    meta: { version, created_at, updated_at, deleted_at },
  };
}

export type DramaPageRecord = ReturnType<typeof fromRow>;
const columns = "id, drama_id, data_path, is_cdn, version, created_at, updated_at, deleted_at";

function selectPage(db: D1Database, id: string) {
  return db.prepare(`SELECT ${columns} FROM drama WHERE drama_id = ?`).bind(id);
}

function notFound() {
  return new ApiError(404, "NOT_FOUND", "Drama page not found.");
}

function versionConflict(version: number) {
  return new ApiError(409, "VERSION_CONFLICT", "Record version does not match.", { current_version: version });
}

function audit(db: D1Database, id: string, operation: "create" | "delete" | "restore") {
  return db.prepare(`INSERT INTO drama_change_log (drama_id, operation, version, snapshot, created_at)
    SELECT drama_id, ?, version, json_object(
      'id', id, 'drama_id', drama_id, 'data_path', json(data_path),
      'is_cdn', json(CASE is_cdn WHEN 1 THEN 'true' ELSE 'false' END),
      'version', version, 'created_at', created_at, 'updated_at', updated_at, 'deleted_at', deleted_at
    ), updated_at
    FROM drama WHERE drama_id = ? AND changes() = 1`).bind(operation, id);
}

export async function createDramaPage(db: D1Database, id: string) {
  const now = nowIso();
  try {
    const [, , result] = await db.batch<Row>([
      db.prepare("INSERT INTO drama (drama_id, created_at, updated_at) VALUES (?, ?, ?)").bind(id, now, now),
      audit(db, id, "create"),
      selectPage(db, id),
    ]);
    return fromRow(result.results[0]);
  } catch (error) {
    if (isUniqueConstraintError(error) && errorText(error).includes("drama.drama_id")) {
      throw new ApiError(409, "DUPLICATE_DRAMA_ID", "drama_id already exists.");
    }
    throw error;
  }
}

export async function getDramaPage(db: D1Database, id: string, includeDeleted = false) {
  const row = await selectPage(db, id).first<Row>();
  if (!row || (!includeDeleted && row.deleted_at !== null)) throw notFound();
  return fromRow(row);
}

export async function listDramaPages(db: D1Database, query: DramaPageList) {
  const { page, limit, sort, order, include_deleted, is_cdn } = query;
  const conditions = [include_deleted ? "1 = 1" : "deleted_at IS NULL"];
  const bindings: number[] = [];
  if (is_cdn !== undefined) {
    conditions.push("is_cdn = ?");
    bindings.push(Number(is_cdn));
  }
  const scope = `FROM drama WHERE ${conditions.join(" AND ")}`;
  const direction = order === "desc" ? "DESC" : "ASC";
  const [count, rows] = await db.batch<Row | { total: number }>([
    db.prepare(`SELECT count(*) AS total ${scope}`).bind(...bindings),
    db.prepare(`SELECT ${columns} ${scope} ORDER BY ${sort} ${direction}, id ${direction} LIMIT ? OFFSET ?`)
      .bind(...bindings, limit, (page - 1) * limit),
  ]);
  const total = (count.results[0] as { total: number }).total;
  return { data: (rows.results as Row[]).map(fromRow), pagination: { page, limit, total, total_pages: Math.ceil(total / limit) } };
}

// Called in the same per-page queue as document writes.
export async function changeDramaPage(
  db: D1Database, id: string, version: number, operation: "delete" | "restore",
  verifyReadiness: (record: DramaPageRecord) => Promise<boolean>,
) {
  const record = await getDramaPage(db, id, true);
  if (record.meta.version !== version) throw versionConflict(record.meta.version);
  const restoring = operation === "restore";
  if (restoring && !record.meta.deleted_at) {
    throw new ApiError(409, "DRAMA_NOT_DELETED", "Drama page is already active.");
  }
  if (!restoring && record.meta.deleted_at) throw notFound();

  const ready = restoring && await verifyReadiness(record);
  const now = nowIso();
  const [write, , result] = await db.batch<Row>([
    db.prepare(`UPDATE drama SET deleted_at = ?, updated_at = ?, version = version + 1, is_cdn = ?
      WHERE drama_id = ? AND version = ? AND deleted_at IS ${restoring ? "NOT " : ""}NULL`)
      .bind(restoring ? null : now, now, Number(ready), id, version),
    audit(db, id, operation),
    selectPage(db, id),
  ]);
  const row = result.results[0];
  if (!row) throw notFound();
  if (write.meta.changes !== 1) throw versionConflict(row.version);
  return fromRow(row);
}

export async function setDramaPageReadiness(db: D1Database, id: string, ready: boolean) {
  await db.prepare("UPDATE drama SET is_cdn = ? WHERE drama_id = ? AND deleted_at IS NULL AND is_cdn <> ?")
    .bind(Number(ready), id, Number(ready)).run();
}
