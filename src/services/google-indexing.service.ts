import { ApiError, isUniqueConstraintError } from "../lib/errors";
import type { IndexingInput, IndexingQuery } from "../schemas/google-indexing.schema";

type IndexingRecord = IndexingInput & { id: number };
const rowFields = "reason, source, validation, trend, pages, latest_status_date";
const recordFields = `id, ${rowFields}`;

function values(row: IndexingInput) {
  return [row.reason, row.source, row.validation, row.trend, row.pages, row.latest_status_date];
}

function recordNotFound() {
  return new ApiError(404, "NOT_FOUND", "Google indexing record not found.");
}

async function saveRecord(statement: D1PreparedStatement) {
  try {
    const row = await statement.first<IndexingRecord>();
    if (!row) throw recordNotFound();
    return row;
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new ApiError(409, "DUPLICATE_GOOGLE_INDEXING_RECORD", "This reason already exists for the snapshot date.");
    }
    throw error;
  }
}

export async function listIndexingRecords(db: D1Database, query: IndexingQuery) {
  const dateClause = query.latest_status_date ? " AND latest_status_date = ?" : "";
  const dateValues = query.latest_status_date ? [query.latest_status_date] : [];
  const { results } = await db.prepare(
    `SELECT ${recordFields} FROM google_indexing WHERE id > ?${dateClause} ORDER BY id LIMIT ?`,
  ).bind(query.after_id ?? 0, ...dateValues, query.limit + 1).all<IndexingRecord>();
  const data = results.slice(0, query.limit);
  return {
    data,
    next_after_id: results.length > query.limit ? data.at(-1)?.id ?? null : null,
  };
}

export async function getIndexingRecord(db: D1Database, id: number) {
  const row = await db.prepare(`SELECT ${recordFields} FROM google_indexing WHERE id = ?`)
    .bind(id).first<IndexingRecord>();
  if (!row) throw recordNotFound();
  return row;
}

export function createIndexingRecord(db: D1Database, row: IndexingInput) {
  return saveRecord(db.prepare(
    `INSERT INTO google_indexing (${rowFields}) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${recordFields}`,
  ).bind(...values(row)));
}

export function replaceIndexingRecord(db: D1Database, id: number, row: IndexingInput) {
  return saveRecord(db.prepare(
    `UPDATE google_indexing SET (${rowFields}) = (?, ?, ?, ?, ?, ?) WHERE id = ? RETURNING ${recordFields}`,
  ).bind(...values(row), id));
}

export async function deleteIndexingRecord(db: D1Database, id: number) {
  const { meta } = await db.prepare("DELETE FROM google_indexing WHERE id = ?").bind(id).run();
  if (meta.changes === 0) throw recordNotFound();
}

export async function upsertIndexingSnapshot(db: D1Database, date: string, rows: Omit<IndexingInput, "latest_status_date">[]) {
  const sql = `
    INSERT INTO google_indexing (${rowFields}) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(latest_status_date, reason) DO UPDATE SET
      source = excluded.source, validation = excluded.validation, trend = excluded.trend, pages = excluded.pages
    RETURNING ${recordFields}
  `;
  const results = await db.batch<IndexingRecord>(
    rows.map((row) => db.prepare(sql).bind(...values({ ...row, latest_status_date: date }))),
  );
  return results.flatMap(({ results }) => results);
}
