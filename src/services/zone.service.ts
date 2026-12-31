import { ApiError, errorText } from "../lib/errors";
import { nowIso } from "../lib/http";
import { defaultZoneLanguage } from "../schemas/zone.schema";
import type {
  Zone, ZoneCategory, ZoneCategoryId, ZoneCategoryInput, ZoneCategoryList, ZoneCategoryMcpList,
  ZoneCategoryPatch, ZoneId, ZoneInput, ZoneLanguage, ZoneList, ZoneMcpList, ZonePatch,
} from "../schemas/zone.schema";

type ZoneRow = Omit<Zone, "items">;
type ZoneCategoryRow = Omit<ZoneCategory, "critical" | "scenes"> & { critical: string; scenes: string };
type SoftChange<Patch> = { operation: "update"; patch: Patch } | { operation: "delete" | "restore" };
type Versioned = { version: number; deleted_at?: string | null };
type Binding = string | number | null;
type RecordKind = "zone" | "category";
const tables = {
  th: { zones: "zones", categories: "zone_categories" },
  en: { zones: "zones_en", categories: "zone_categories_en" },
} as const satisfies Record<ZoneLanguage, { zones: string; categories: string }>;
type ZoneTables = (typeof tables)[ZoneLanguage];

function categoryFromRow(row: ZoneCategoryRow): ZoneCategory {
  return {
    ...row,
    critical: JSON.parse(row.critical),
    scenes: JSON.parse(row.scenes),
  };
}

function notFound(kind: RecordKind) {
  return new ApiError(404, "NOT_FOUND", kind === "zone" ? "Zone not found." : "Zone category not found.");
}

function visible<Row extends Versioned>(row: Row | null, includeDeleted: boolean, kind: RecordKind): Row {
  if (!row || (!includeDeleted && row.deleted_at)) throw notFound(kind);
  return row;
}

function checkVersion(row: Versioned, version: number) {
  if (row.version !== version) {
    throw new ApiError(409, "VERSION_CONFLICT", "Record version does not match.", { current_version: row.version });
  }
}

function zoneWriteError(error: unknown): never {
  const message = errorText(error);
  if (message.includes("ZONE_IN_USE")) {
    throw new ApiError(409, "ZONE_IN_USE", "Remove or delete all active zone categories before deleting this zone.");
  }
  if (message.includes("INVALID_ZONE")) {
    throw new ApiError(400, "INVALID_ZONE", "zone_id must refer to an active zone.");
  }
  throw error;
}

function selectZoneRow(db: D1Database, id: number, table: ZoneTables["zones"]) {
  return db.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id);
}

function selectCategoryRow(db: D1Database, id: number, table: ZoneTables["categories"]) {
  return db.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id);
}

async function categoriesByZone(db: D1Database, ids: number[], includeDeleted: boolean, table: ZoneTables["categories"]) {
  const grouped = new Map<number, ZoneCategory[]>();
  if (!ids.length) return grouped;
  const placeholders = ids.map(() => "?").join(",");
  const { results } = await db.prepare(
    `SELECT * FROM ${table} WHERE zone_id IN (${placeholders})
     ${includeDeleted ? "" : "AND deleted_at IS NULL"} ORDER BY id`,
  ).bind(...ids).all<ZoneCategoryRow>();
  for (const row of results) {
    const category = categoryFromRow(row);
    const items = grouped.get(category.zone_id) ?? [];
    items.push(category);
    grouped.set(category.zone_id, items);
  }
  return grouped;
}

export async function getZone(db: D1Database, id: ZoneId, includeDeleted = false,
  language: ZoneLanguage = defaultZoneLanguage) {
  const { zones, categories } = tables[language];
  const row = visible(await selectZoneRow(db, id.zone_id, zones).first<ZoneRow>(), includeDeleted, "zone");
  const grouped = await categoriesByZone(db, [row.id], includeDeleted, categories);
  return { ...row, items: grouped.get(row.id) ?? [] };
}

export async function listZones(db: D1Database, query: ZoneList | ZoneMcpList,
  language: ZoneLanguage = defaultZoneLanguage) {
  const { zones, categories } = tables[language];
  const includeDeleted = query.include_deleted ?? false;
  const conditions: string[] = [];
  const bindings: Binding[] = [];
  if (!includeDeleted) conditions.push("deleted_at IS NULL");
  if (query.zone_group !== undefined) {
    conditions.push("zone_group = ?");
    bindings.push(query.zone_group);
  }
  const scope = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const [counts, rows] = await db.batch<ZoneRow | { total: number }>([
    db.prepare(`SELECT count(*) AS total FROM ${zones} ${scope}`).bind(...bindings),
    db.prepare(`SELECT * FROM ${zones} ${scope} ORDER BY id LIMIT ? OFFSET ?`)
      .bind(...bindings, query.limit, Math.min((query.page - 1) * query.limit, Number.MAX_SAFE_INTEGER)),
  ]);
  const { total } = counts.results[0] as { total: number };
  const zoneRows = rows.results as ZoneRow[];
  const grouped = await categoriesByZone(db, zoneRows.map((row) => row.id), includeDeleted, categories);
  return {
    data: zoneRows.map((row) => ({ ...row, items: grouped.get(row.id) ?? [] })),
    pagination: { page: query.page, limit: query.limit, total, total_pages: Math.ceil(total / query.limit) },
  };
}

export async function getZoneCategory(db: D1Database, id: ZoneCategoryId, includeDeleted = false,
  language: ZoneLanguage = defaultZoneLanguage) {
  const row = visible(await selectCategoryRow(db, id.zone_category_id, tables[language].categories).first<ZoneCategoryRow>(),
    includeDeleted, "category");
  return categoryFromRow(row);
}

export async function listZoneCategories(db: D1Database, query: ZoneCategoryList | ZoneCategoryMcpList,
  language: ZoneLanguage = defaultZoneLanguage) {
  const { categories } = tables[language];
  const includeDeleted = query.include_deleted ?? false;
  const conditions: string[] = [];
  const bindings: Binding[] = [];
  if (!includeDeleted) conditions.push("deleted_at IS NULL");
  if (query.zone_id !== undefined) {
    conditions.push("zone_id = ?");
    bindings.push(query.zone_id);
  }
  const scope = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const [counts, rows] = await db.batch<ZoneCategoryRow | { total: number }>([
    db.prepare(`SELECT count(*) AS total FROM ${categories} ${scope}`).bind(...bindings),
    db.prepare(`SELECT * FROM ${categories} ${scope} ORDER BY id LIMIT ? OFFSET ?`)
      .bind(...bindings, query.limit, Math.min((query.page - 1) * query.limit, Number.MAX_SAFE_INTEGER)),
  ]);
  const { total } = counts.results[0] as { total: number };
  return {
    data: (rows.results as ZoneCategoryRow[]).map(categoryFromRow),
    pagination: { page: query.page, limit: query.limit, total, total_pages: Math.ceil(total / query.limit) },
  };
}

export async function createZone(db: D1Database, input: ZoneInput, language: ZoneLanguage = defaultZoneLanguage) {
  try {
    const result = await db.prepare(`INSERT INTO ${tables[language].zones} (zone_name, zone_group, recommended_outfits)
      VALUES (?, ?, ?)`)
      .bind(input.zone_name, input.zone_group, input.recommended_outfits).run();
    return await getZone(db, { zone_id: Number(result.meta.last_row_id) }, false, language);
  } catch (error) {
    zoneWriteError(error);
  }
}

export async function createZoneCategory(db: D1Database, input: ZoneCategoryInput,
  language: ZoneLanguage = defaultZoneLanguage) {
  try {
    const result = await db.prepare(`INSERT INTO ${tables[language].categories}
      (zone_id, name, recommended_outfits, critical, scenes, mood, reference) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(input.zone_id, input.name, input.recommended_outfits, JSON.stringify(input.critical),
        JSON.stringify(input.scenes), input.mood, input.reference).run();
    return await getZoneCategory(db, { zone_category_id: Number(result.meta.last_row_id) }, false, language);
  } catch (error) {
    zoneWriteError(error);
  }
}

function softChangeStatement(db: D1Database, table: ZoneTables[keyof ZoneTables], id: number, version: number,
  operation: "update" | "delete" | "restore", assignments: string, values: Binding[]) {
  const restoring = operation === "restore";
  const now = nowIso();
  const set = operation === "update" ? assignments : "deleted_at = ?";
  const bindings = operation === "update" ? values : [restoring ? null : now];
  return db.prepare(`UPDATE ${table} SET ${set}, updated_at = ?, version = version + 1
    WHERE id = ? AND version = ? AND deleted_at IS ${restoring ? "NOT " : ""}NULL`)
    .bind(...bindings, now, id, version);
}

async function writeAndRead<Row extends Versioned>(db: D1Database, writes: D1PreparedStatement[],
  select: D1PreparedStatement, kind: RecordKind,
  precondition?: { version: number; operation: "update" | "delete" | "restore" }) {
  try {
    const results = await db.batch<Row>([...writes, select]);
    const selected = results[writes.length];
    const row = selected.results[0];
    if (results[writes.length - 1].meta.changes === 1) return visible(row ?? null, true, kind);
    if (!precondition) throw new Error("Zone insert did not create a record.");
    const current = visible(row ?? null, true, kind);
    checkVersion(current, precondition.version);
    if (precondition.operation === "restore") {
      throw new ApiError(409, kind === "zone" ? "ZONE_NOT_DELETED" : "ZONE_CATEGORY_NOT_DELETED",
        kind === "zone" ? "Zone is already active." : "Zone category is already active.");
    }
    throw notFound(kind);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    zoneWriteError(error);
  }
}

export async function changeZone(db: D1Database, id: ZoneId, version: number,
  change: SoftChange<ZonePatch>, language: ZoneLanguage = defaultZoneLanguage) {
  const { zones } = tables[language];
  const patch = change.operation === "update" ? change.patch : {};
  const update = softChangeStatement(db, zones, id.zone_id, version, change.operation,
    `zone_name = coalesce(?, zone_name), zone_group = coalesce(?, zone_group),
     recommended_outfits = coalesce(?, recommended_outfits)`,
    [patch.zone_name ?? null, patch.zone_group ?? null, patch.recommended_outfits ?? null]);
  const row = await writeAndRead<ZoneRow>(db, [update], selectZoneRow(db, id.zone_id, zones), "zone",
    { version, operation: change.operation });
  return getZone(db, { zone_id: row.id }, row.deleted_at !== null, language);
}

export async function changeZoneCategory(db: D1Database, id: ZoneCategoryId, version: number,
  change: SoftChange<ZoneCategoryPatch>, language: ZoneLanguage = defaultZoneLanguage) {
  const { categories } = tables[language];
  const patch = change.operation === "update" ? change.patch : {};
  const update = softChangeStatement(db, categories, id.zone_category_id, version, change.operation,
    `name = coalesce(?, name), recommended_outfits = coalesce(?, recommended_outfits),
     critical = coalesce(?, critical), scenes = coalesce(?, scenes),
     mood = coalesce(?, mood), reference = coalesce(?, reference)`,
    [patch.name ?? null, patch.recommended_outfits ?? null,
      patch.critical ? JSON.stringify(patch.critical) : null,
      patch.scenes ? JSON.stringify(patch.scenes) : null,
      patch.mood ?? null, patch.reference ?? null]);
  const row = await writeAndRead<ZoneCategoryRow>(db, [update], selectCategoryRow(db, id.zone_category_id, categories),
    "category", { version, operation: change.operation });
  return categoryFromRow(row);
}
