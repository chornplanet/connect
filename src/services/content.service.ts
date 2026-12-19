import { ApiError, errorText, isUniqueConstraintError } from "../lib/errors";
import { MAX_BODY_BYTES, nowIso } from "../lib/http";
import type {
  ContentCategory, ContentCategoryId, ContentCategoryInput, ContentCategoryList, ContentCategoryPatch,
  ContentSlot, ContentSlotId, ContentSlotInput, ContentSlotList,
  ContentSubcategory, ContentSubcategoryId, ContentSubcategoryInput, ContentSubcategoryList, ContentSubcategoryPatch,
} from "../schemas/content.schema";

type CategoryRow = Omit<ContentCategory, "en" | "th"> & { en: string; th: string };
type SlotRow = Omit<ContentSlot, "day_en" | "day_th" | "timezone">;
type SoftChange<Patch> = { operation: "update"; patch: Patch } | { operation: "delete" | "restore" };
type Versioned = { version: number; deleted_at?: string | null };
type Binding = string | number | null;

const timezone = "Asia/Bangkok";
const dayLabels = {
  mon: ["Monday", "จันทร์"],
  tue: ["Tuesday", "อังคาร"],
  wed: ["Wednesday", "พุธ"],
  thu: ["Thursday", "พฤหัสบดี"],
  fri: ["Friday", "ศุกร์"],
  sat: ["Saturday", "เสาร์"],
  sun: ["Sunday", "อาทิตย์"],
} as const;
const weekdays = Object.keys(dayLabels);
const categoryColumns = `c.*,
  CASE WHEN c.deleted_at IS NOT NULL THEN 0 ELSE coalesce(round(
    100.0 * c.target_per_week / (SELECT sum(target_per_week) FROM content_categories WHERE deleted_at IS NULL), 1
  ), 0) END AS ratio,
  (SELECT count(*) FROM content_schedule WHERE content_id = c.content_id) AS scheduled_per_week`;
const categoryScope = "FROM content_categories AS c";
const subcategoryScope = "FROM content_subcategories";
const slotScope = "FROM content_schedule";
const categoryOrder = "ORDER BY c.sort_order, c.id";
const subcategoryOrder = "ORDER BY sort_order, id";
const slotOrder = `ORDER BY CASE day ${weekdays.map((day, index) => `WHEN '${day}' THEN ${index}`).join(" ")} END, time`;
const categoryKey = "content_id = ?";
const subcategoryKey = "content_id = ? AND sub_category_id = ?";
const slotKey = "day = ? AND time = ?";

function categoryFromRow({ en, th, ...row }: CategoryRow): ContentCategory {
  return { ...row, en: JSON.parse(en), th: JSON.parse(th) };
}

function slotFromRow(row: SlotRow): ContentSlot {
  const [day_en, day_th] = dayLabels[row.day];
  return { ...row, day_en, day_th, timezone };
}

function notFound() {
  return new ApiError(404, "NOT_FOUND", "Content plan record not found.");
}

function visible<Row extends Versioned>(row: Row | null, includeDeleted = false): Row {
  if (!row || (!includeDeleted && row.deleted_at)) throw notFound();
  return row;
}

function checkVersion(row: Versioned, version: number) {
  if (row.version !== version) {
    throw new ApiError(409, "VERSION_CONFLICT", "Record version does not match.", { current_version: row.version });
  }
}

function contentWriteError(error: unknown): never {
  const message = errorText(error);
  if (message.includes("CONTENT_CATEGORY_IN_USE")) {
    throw new ApiError(409, "CONTENT_CATEGORY_IN_USE", "Remove active subcategories, schedule references, and active Drama Trailer references before deleting this category.");
  }
  if (message.includes("CONTENT_SUBCATEGORY_IN_USE")) {
    throw new ApiError(409, "CONTENT_SUBCATEGORY_IN_USE", "Reassign or delete active Drama Trailers before deleting this subcategory.");
  }
  if (message.includes("INVALID_CONTENT_CATEGORY")) {
    throw new ApiError(400, "INVALID_CONTENT_CATEGORY", "content_id must refer to an active category.");
  }
  if (isUniqueConstraintError(error)) {
    if (message.includes("idx_content_subcategories_active_label") || /content_subcategories\.sub_category\b/.test(message)) {
      throw new ApiError(409, "DUPLICATE_CONTENT_SUBCATEGORY_LABEL", "An active subcategory already uses this label.");
    }
    if (message.includes("content_subcategories.sub_category_id")) {
      throw new ApiError(409, "DUPLICATE_CONTENT_SUBCATEGORY_ID", "This category already has that subcategory ID. Restore it if deleted.");
    }
    if (message.includes("content_categories.content_id")) {
      throw new ApiError(409, "DUPLICATE_CONTENT_CATEGORY_ID", "This category ID already exists. Restore it if deleted.");
    }
    if (message.includes("content_schedule.day")) {
      throw new ApiError(409, "DUPLICATE_CONTENT_SLOT", "This weekday and time already have a slot.");
    }
  }
  throw error;
}

function selectCategory(db: D1Database, { content_id }: ContentCategoryId) {
  return db.prepare(`SELECT ${categoryColumns} ${categoryScope} WHERE c.content_id = ?`).bind(content_id);
}

function selectSubcategory(db: D1Database, { content_id, sub_category_id }: ContentSubcategoryId) {
  return db.prepare(`SELECT * ${subcategoryScope} WHERE ${subcategoryKey}`).bind(content_id, sub_category_id);
}

function selectSlot(db: D1Database, { day, time }: ContentSlotId) {
  return db.prepare(`SELECT * ${slotScope} WHERE ${slotKey}`).bind(day, time);
}

export async function getContentCategory(db: D1Database, id: ContentCategoryId, includeDeleted?: boolean) {
  return categoryFromRow(visible(await selectCategory(db, id).first<CategoryRow>(), includeDeleted));
}

export async function getContentSubcategory(db: D1Database, id: ContentSubcategoryId, includeDeleted?: boolean) {
  return visible(await selectSubcategory(db, id).first<ContentSubcategory>(), includeDeleted);
}

export async function getContentSlot(db: D1Database, id: ContentSlotId) {
  return slotFromRow(visible(await selectSlot(db, id).first<SlotRow>()));
}

async function listRows<Row, Output>(db: D1Database, scope: string, columns: string, order: string,
  bindings: Binding[], { page, limit }: { page: number; limit: number }, fromRow: (row: Row) => Output) {
  const [counts, rows] = await db.batch<Row | { total: number }>([
    db.prepare(`SELECT count(*) AS total ${scope}`).bind(...bindings),
    db.prepare(`SELECT ${columns} ${scope} ${order} LIMIT ? OFFSET ?`)
      .bind(...bindings, limit, Math.min((page - 1) * limit, Number.MAX_SAFE_INTEGER)),
  ]);
  const { total } = counts.results[0] as { total: number };
  return { data: (rows.results as Row[]).map(fromRow), pagination: { page, limit, total, total_pages: Math.ceil(total / limit) } };
}

export function listContentCategories(db: D1Database, query: ContentCategoryList) {
  const scope = query.include_deleted ? categoryScope : `${categoryScope} WHERE c.deleted_at IS NULL`;
  return listRows(db, scope, categoryColumns, categoryOrder, [], query, categoryFromRow);
}

export function listContentSubcategories(db: D1Database, query: ContentSubcategoryList) {
  const conditions = query.include_deleted ? [] : ["deleted_at IS NULL"];
  const bindings: Binding[] = [];
  if (query.content_id !== undefined) {
    conditions.push(categoryKey);
    bindings.push(query.content_id);
  }
  const scope = conditions.length ? `${subcategoryScope} WHERE ${conditions.join(" AND ")}` : subcategoryScope;
  return listRows(db, scope, "*", subcategoryOrder, bindings, query, (row: ContentSubcategory) => row);
}

export function listContentSchedule(db: D1Database, query: ContentSlotList) {
  const conditions: string[] = [];
  const bindings: Binding[] = [];
  if (query.day !== undefined) {
    conditions.push("day = ?");
    bindings.push(query.day);
  }
  if (query.content_id !== undefined) {
    conditions.push(categoryKey);
    bindings.push(query.content_id);
  }
  const scope = conditions.length ? `${slotScope} WHERE ${conditions.join(" AND ")}` : slotScope;
  return listRows(db, scope, "*", slotOrder, bindings, query, slotFromRow);
}

export async function getContentPlan(db: D1Database) {
  const limit = 100;
  const [categories, subcategories, slots] = await db.batch<CategoryRow | ContentSubcategory | SlotRow>([
    db.prepare(`SELECT ${categoryColumns} ${categoryScope} WHERE c.deleted_at IS NULL ${categoryOrder} LIMIT ?`).bind(limit + 1),
    db.prepare(`SELECT * ${subcategoryScope} WHERE deleted_at IS NULL ${subcategoryOrder} LIMIT ?`).bind(limit + 1),
    db.prepare(`SELECT * ${slotScope} ${slotOrder} LIMIT ?`).bind(limit + 1),
  ]);
  const tooLarge = () => new ApiError(409, "RESULT_TOO_LARGE", "Use the paginated Content list endpoints or tools.");
  if ([categories, subcategories, slots].some(({ results }) => results.length > limit)) throw tooLarge();
  const categoryRows = categories.results as CategoryRow[];
  const data = {
    timezone,
    categories: categoryRows.map(categoryFromRow),
    subcategories: subcategories.results as ContentSubcategory[],
    schedule: (slots.results as SlotRow[]).map(slotFromRow),
    summary: {
      begin_per_week: categoryRows.reduce((total, row) => total + row.begin_per_week, 0),
      target_per_week: categoryRows.reduce((total, row) => total + row.target_per_week, 0),
      scheduled_per_week: slots.results.length,
    },
  };
  if (new TextEncoder().encode(JSON.stringify({ data })).byteLength > MAX_BODY_BYTES) throw tooLarge();
  return data;
}

async function writeAndRead<Row extends Versioned>(db: D1Database, writes: D1PreparedStatement[],
  select: D1PreparedStatement, precondition?: { version: number; operation: "update" | "delete" | "restore" }) {
  try {
    const results = await db.batch<Row>([...writes, select]);
    const row = results[writes.length].results[0];
    if (results[writes.length - 1].meta.changes === 1) return visible(row ?? null, true);
    if (!precondition) throw new Error("Content insert did not create a record.");
    const current = visible(row ?? null, true);
    checkVersion(current, precondition.version);
    if (precondition.operation === "restore") {
      throw new ApiError(409, "CONTENT_NOT_DELETED", "Content plan record is already active.");
    }
    throw notFound();
  } catch (error) {
    contentWriteError(error);
  }
}

export async function createContentCategory(db: D1Database, input: ContentCategoryInput) {
  const insert = db.prepare(`INSERT INTO content_categories
    (content_id, short, en, th, begin_per_week, target_per_week, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(input.content_id, input.short, JSON.stringify(input.en), JSON.stringify(input.th),
      input.begin_per_week, input.target_per_week, input.sort_order);
  return categoryFromRow(await writeAndRead<CategoryRow>(db, [insert], selectCategory(db, input)));
}

export function createContentSubcategory(db: D1Database, input: ContentSubcategoryInput) {
  const insert = db.prepare(`INSERT INTO content_subcategories
    (content_id, sub_category_id, sub_category, description_en, description_th, sort_order) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(input.content_id, input.sub_category_id, input.sub_category, input.description_en, input.description_th, input.sort_order);
  return writeAndRead<ContentSubcategory>(db, [insert], selectSubcategory(db, input));
}

function softChangeStatement(db: D1Database, table: string, key: string, identity: string[], version: number,
  operation: "update" | "delete" | "restore", assignments: string, values: Binding[]) {
  const restoring = operation === "restore";
  const now = nowIso();
  const set = operation === "update" ? assignments : "deleted_at = ?";
  const bindings = operation === "update" ? values : [restoring ? null : now];
  return db.prepare(`UPDATE ${table} SET ${set}, updated_at = ?, version = version + 1
    WHERE ${key} AND version = ? AND deleted_at IS ${restoring ? "NOT " : ""}NULL`)
    .bind(...bindings, now, ...identity, version);
}

export async function changeContentCategory(db: D1Database, id: ContentCategoryId, version: number,
  change: SoftChange<ContentCategoryPatch>) {
  const patch = change.operation === "update" ? change.patch : {};
  const update = softChangeStatement(db, "content_categories", categoryKey, [id.content_id], version, change.operation,
    `short = coalesce(?, short), en = coalesce(?, en), th = coalesce(?, th),
     begin_per_week = coalesce(?, begin_per_week), target_per_week = coalesce(?, target_per_week),
     sort_order = coalesce(?, sort_order)`,
    [patch.short ?? null, patch.en ? JSON.stringify(patch.en) : null, patch.th ? JSON.stringify(patch.th) : null,
      patch.begin_per_week ?? null, patch.target_per_week ?? null, patch.sort_order ?? null]);
  return categoryFromRow(await writeAndRead<CategoryRow>(db, [update], selectCategory(db, id), { version, operation: change.operation }));
}

export function changeContentSubcategory(db: D1Database, id: ContentSubcategoryId, version: number,
  change: SoftChange<ContentSubcategoryPatch>) {
  const patch = change.operation === "update" ? change.patch : {};
  const update = softChangeStatement(db, "content_subcategories", subcategoryKey, [id.content_id, id.sub_category_id],
    version, change.operation,
    `sub_category = coalesce(?, sub_category), description_en = coalesce(?, description_en),
     description_th = coalesce(?, description_th), sort_order = coalesce(?, sort_order)`,
    [patch.sub_category ?? null, patch.description_en ?? null, patch.description_th ?? null, patch.sort_order ?? null]);
  return writeAndRead<ContentSubcategory>(db, [update], selectSubcategory(db, id), { version, operation: change.operation });
}

const scheduleRevision = "(SELECT version FROM content_schedule_revision WHERE id = 1)";
const advanceScheduleRevision = "UPDATE content_schedule_revision SET version = version + 1 WHERE id = 1";

export async function createContentSlot(db: D1Database, input: ContentSlotInput) {
  const insert = db.prepare(`INSERT INTO content_schedule (day, time, content_id, version) VALUES (?, ?, ?, ${scheduleRevision})`)
    .bind(input.day, input.time, input.content_id);
  return slotFromRow(await writeAndRead<SlotRow>(db, [db.prepare(advanceScheduleRevision), insert], selectSlot(db, input)));
}

export async function updateContentSlot(db: D1Database, id: ContentSlotId, version: number, { content_id }: ContentCategoryId) {
  const advance = db.prepare(`${advanceScheduleRevision}
    AND EXISTS (SELECT 1 FROM content_schedule WHERE ${slotKey} AND version = ?)`).bind(id.day, id.time, version);
  const update = db.prepare(`UPDATE content_schedule SET content_id = ?, version = ${scheduleRevision}, updated_at = ?
    WHERE ${slotKey} AND version = ?`).bind(content_id, nowIso(), id.day, id.time, version);
  return slotFromRow(await writeAndRead<SlotRow>(db, [advance, update], selectSlot(db, id), { version, operation: "update" }));
}

export async function deleteContentSlot(db: D1Database, id: ContentSlotId, version: number) {
  const [selected] = await db.batch<SlotRow>([
    selectSlot(db, id),
    db.prepare(`DELETE FROM content_schedule WHERE ${slotKey} AND version = ?`).bind(id.day, id.time, version),
  ]);
  const row = visible(selected.results[0] ?? null);
  checkVersion(row, version);
  return slotFromRow(row);
}
