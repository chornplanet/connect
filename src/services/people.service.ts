import {
  ApiError,
  classifyUniqueConstraint,
  zodErrorDetails,
  type UniqueConflictKind,
} from "../lib/errors";
import { escapeLike, generatePeopleId, nowIso } from "../lib/http";
import { normalizeNameKey } from "../lib/name-key";
import {
  computeChangedFields,
  mergeInfo,
  normalizeInfo,
  personSnapshot,
  rowToPerson,
  rowToRecord,
  serializeInfo,
  toPersonObject,
} from "../lib/person";
import {
  personInputSchema,
  roleValueSchema,
  type PersonInput,
  type PersonPatch,
} from "../schemas/people.schema";
import {
  GENDER_PREFIX,
  type CursorMeta,
  type EnglishInfo,
  type EnglishInfoInput,
  type PaginationMeta,
  type Person,
  type PersonRecord,
  type PopulationRow,
  type ThaiInfo,
  type ThaiInfoInput,
} from "../types/people";
import type { ListQuery, SearchQuery } from "../schemas/query.schema";

export type MutationSource = "api" | "sync";

export interface MutationOptions {
  source?: MutationSource;
  operationId?: string;
}

export interface MutationOutcome {
  record: PersonRecord;
  changeId: number | null;
}

const PERSON_SNAPSHOT_SQL = `json_object(
  'id', id,
  'people_id', people_id,
  'gendercide', gendercide,
  'age', age,
  'is_web', json(CASE WHEN is_web = 1 THEN 'true' ELSE 'false' END),
  'is_warrior', json(CASE WHEN is_warrior = 1 THEN 'true' ELSE 'false' END),
  'is_multiverse', json(CASE WHEN is_multiverse = 1 THEN 'true' ELSE 'false' END),
  'role', role,
  'is_style', json(CASE WHEN is_style = 1 THEN 'true' ELSE 'false' END),
  'is_drama', json(CASE WHEN is_drama = 1 THEN 'true' ELSE 'false' END),
  'image', json(image),
  'th_info', json(th_info),
  'en_info', json(en_info)
)`;

export const PROJECT_FLAGS = {
  web: "is_web",
  warrior: "is_warrior",
  multiverse: "is_multiverse",
  style: "is_style",
  drama: "is_drama",
} as const;

type Project = keyof typeof PROJECT_FLAGS;

function isProject(value: string): value is Project {
  return Object.hasOwn(PROJECT_FLAGS, value);
}

const SORT_COLUMNS: Record<string, string> = {
  id: "id",
  people_id: "people_id",
  updated_at: "updated_at",
  created_at: "created_at",
  nickname: "json_extract(en_info, '$.nickname') COLLATE NOCASE",
};

function flag(value: boolean): number {
  return value ? 1 : 0;
}

function personFromInput(id: number, input: PersonInput): Person {
  return {
    id,
    people_id: input.people_id as string,
    gendercide: input.gendercide as string,
    ...(input.age === undefined ? {} : { age: input.age }),
    is_web: input.is_web,
    is_warrior: input.is_warrior,
    is_multiverse: input.is_multiverse,
    role: input.role,
    is_style: input.is_style,
    is_drama: input.is_drama,
    image: { count: 0, srcs: [] },
    th_info: normalizeInfo(input.th_info as ThaiInfo),
    en_info: normalizeInfo(input.en_info as EnglishInfo),
  };
}

function versionConflict(currentVersion: number): ApiError {
  return new ApiError(
    409,
    "VERSION_CONFLICT",
    "The record version does not match the current version.",
    { current_version: currentVersion },
  );
}

function notFound(): ApiError {
  return new ApiError(404, "NOT_FOUND", "Person not found.");
}

function throwUniqueConflict(
  kind: UniqueConflictKind,
  context: { peopleId: string; gendercide: string },
): never {
  if (kind === "people_id") {
    throw new ApiError(409, "DUPLICATE_PEOPLE_ID", "people_id already exists.");
  }
  if (kind === "gendercide") {
    throw new ApiError(409, "DUPLICATE_GENDERCIDE", "gendercide already exists.");
  }
  if (kind === "th_name" || kind === "en_name") {
    throw new ApiError(409, "DUPLICATE_NAME", "An active person with this full name already exists.", {
      field: kind === "th_name" ? "th_info" : "en_info",
    });
  }
  if (kind === "operation_id") {
    throw new ApiError(409, "DUPLICATE_OPERATION", "This operation_id has already been applied.");
  }
  console.error("Unclassified unique constraint.", {
    people_id: context.peopleId,
    gendercide: context.gendercide,
  });
  throw new ApiError(500, "INTERNAL_ERROR", "The request could not be completed.");
}

async function getRow(
  db: D1Database,
  peopleId: string,
  includeDeleted: boolean,
): Promise<PopulationRow | null> {
  const sql = includeDeleted
    ? "SELECT * FROM population WHERE people_id = ?"
    : "SELECT * FROM population WHERE people_id = ? AND deleted_at IS NULL";
  const row = await db.prepare(sql).bind(peopleId).first<PopulationRow>();
  return row ?? null;
}

async function ensureNoDuplicateNames(
  db: D1Database,
  keys: ReturnType<typeof personNameKeys>,
  excludePeopleId?: string,
): Promise<void> {
  const exclude = excludePeopleId ?? null;

  const row = await db
    .prepare(
      `SELECT schema.ready, candidate.people_id, candidate.field
       FROM population_name_key_schema AS schema
       LEFT JOIN (
         SELECT people_id, 'th_info' AS field
         FROM population
         WHERE deleted_at IS NULL
           AND th_name_key = ?
           AND (? IS NULL OR people_id <> ?)
         UNION ALL
         SELECT people_id, 'en_info' AS field
         FROM population
         WHERE deleted_at IS NULL
           AND en_name_key = ?
           AND (? IS NULL OR people_id <> ?)
       ) AS candidate ON schema.ready = 1
       WHERE schema.id = 1
       LIMIT 1`,
    )
    .bind(keys.th, exclude, exclude, keys.en, exclude, exclude)
    .first<{ ready: number; people_id: string | null; field: string | null }>();

  if (row?.ready !== 1) {
    throw new ApiError(503, "NAME_KEYS_NOT_READY", "Name validation is temporarily unavailable.");
  }
  if (row.people_id) {
    throw new ApiError(409, "DUPLICATE_NAME", "An active person with this full name already exists.", {
      field: row.field,
      people_id: row.people_id,
    });
  }
}

async function ensurePeopleIdAvailable(db: D1Database, peopleId: string): Promise<void> {
  const row = await db
    .prepare("SELECT 1 AS found FROM population WHERE people_id = ? LIMIT 1")
    .bind(peopleId)
    .first<{ found: number }>();
  if (row) {
    throw new ApiError(409, "DUPLICATE_PEOPLE_ID", "people_id already exists.");
  }
}

async function ensureGendercideAvailable(db: D1Database, gendercide: string): Promise<void> {
  const row = await db
    .prepare("SELECT 1 AS found FROM population WHERE gendercide = ? LIMIT 1")
    .bind(gendercide)
    .first<{ found: number }>();
  if (row) {
    throw new ApiError(409, "DUPLICATE_GENDERCIDE", "gendercide already exists.");
  }
}

async function nextGendercide(db: D1Database, prefix: "m" | "w"): Promise<string> {
  const row = await db
    .prepare(
      `SELECT COALESCE(MAX(CAST(substr(gendercide, 2) AS INTEGER)), 0) AS max_number
       FROM population
       WHERE substr(gendercide, 1, 1) = ?`,
    )
    .bind(prefix)
    .first<{ max_number: number | string | null }>();
  const next = Number(row?.max_number ?? 0) + 1;
  return `${prefix}${String(next).padStart(4, "0")}`;
}

function validateMergedPerson(value: unknown): PersonInput {
  const result = personInputSchema.safeParse(value);
  if (!result.success) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      "Request validation failed.",
      zodErrorDetails(result.error),
    );
  }
  return result.data;
}

type DuplicateCandidate = Pick<PersonInput, "people_id" | "gendercide"> & {
  th_info: Pick<ThaiInfoInput, "nickname" | "firstname">;
  en_info: Pick<EnglishInfoInput, "nickname" | "firstname">;
};

function personNameKeys({ th_info, en_info }: DuplicateCandidate) {
  const th = normalizeNameKey(th_info.nickname, th_info.firstname);
  const en = normalizeNameKey(en_info.nickname, en_info.firstname);
  if (!th || !en) throw new ApiError(400, "VALIDATION_ERROR", "Localized full names must not be blank.");
  return { th, en };
}

async function checkCreateConflicts(
  db: D1Database,
  candidate: DuplicateCandidate,
  peopleId: string,
  keys: ReturnType<typeof personNameKeys>,
): Promise<void> {
  await ensureNoDuplicateNames(db, keys);
  await ensurePeopleIdAvailable(db, peopleId);
  if (candidate.gendercide) await ensureGendercideAvailable(db, candidate.gendercide);
}

export async function checkDuplicatePerson(db: D1Database, candidate: DuplicateCandidate) {
  const peopleId = candidate.people_id ?? generatePeopleId(candidate.en_info);
  try {
    await checkCreateConflicts(db, candidate, peopleId, personNameKeys(candidate));
    return { duplicate: false, people_id: peopleId };
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) throw error;
    return {
      duplicate: true,
      people_id: peopleId,
      conflict: { code: error.code, message: error.message, details: error.details },
    };
  }
}

export async function createPerson(
  db: D1Database,
  input: PersonInput,
  options: MutationOptions & { referenceImage?: string } = {},
): Promise<MutationOutcome> {
  const source = options.source ?? "api";
  const peopleId = input.people_id ?? generatePeopleId(input.en_info);
  const providedGendercide = input.gendercide;
  const prefix = GENDER_PREFIX[input.th_info.gender];
  const keys = personNameKeys(input);
  const srcs = options.referenceImage ? [options.referenceImage] : [];

  await checkCreateConflicts(db, input, peopleId, keys);

  let gendercide = providedGendercide ?? (await nextGendercide(db, prefix));

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const now = nowIso();
    const statements = [
      db
        .prepare(
           `INSERT INTO population (
             people_id, gendercide, age, is_web, is_warrior, is_multiverse, role,
             is_style, is_drama, image, th_info, en_info, th_name_key, en_name_key, name_key_version,
             version, created_at, updated_at, deleted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, NULL)`,
        )
        .bind(
          peopleId,
          gendercide,
          input.age ?? null,
          flag(input.is_web),
          flag(input.is_warrior),
          flag(input.is_multiverse),
          input.role,
           flag(input.is_style),
           flag(input.is_drama),
           JSON.stringify({ count: srcs.length, srcs }),
           serializeInfo(input.th_info),
           serializeInfo(input.en_info),
           keys.th,
           keys.en,
          now,
          now,
        ),
      db
        .prepare(
          `INSERT INTO change_log (
            people_id, operation, version, snapshot, previous_snapshot, changed_fields,
            operation_id, source, created_at
          )
          SELECT people_id, 'create', version, ${PERSON_SNAPSHOT_SQL}, NULL, NULL, ?, ?, ?
          FROM population
          WHERE people_id = ?`,
        )
        .bind(options.operationId ?? null, source, now, peopleId),
    ];

    if (options.operationId) {
      statements.push(
        db
          .prepare(
            `INSERT INTO sync_operations (
              operation_id, people_id, action, status, version, change_id, error_code, created_at
            )
            SELECT ?, people_id, 'upsert', 'applied', version,
              (SELECT MAX(id) FROM change_log WHERE people_id = ?),
              NULL, ?
            FROM population
            WHERE people_id = ?`,
          )
          .bind(options.operationId, peopleId, now, peopleId),
      );
    }

    statements.push(
      db.prepare("SELECT * FROM population WHERE people_id = ?").bind(peopleId),
    );

    try {
      const results = await db.batch(statements);
      const selectIndex = statements.length - 1;
      const row = results[selectIndex]?.results[0] as PopulationRow | undefined;
      if (!row) throw new Error("Created person could not be read back.");
      const changeId = Number(results[1]?.meta.last_row_id ?? 0) || null;
      return { record: rowToRecord(row), changeId };
    } catch (error) {
      const kind = classifyUniqueConstraint(error);
      if (kind === "gendercide" && providedGendercide === undefined && attempt < 2) {
        gendercide = await nextGendercide(db, prefix);
        continue;
      }
      if (kind === "th_name" || kind === "en_name") await ensureNoDuplicateNames(db, keys);
      if (kind) throwUniqueConflict(kind, { peopleId, gendercide });
      throw error;
    }
  }

  throw new ApiError(500, "INTERNAL_ERROR", "The request could not be completed.");
}

export async function updatePerson(
  db: D1Database,
  peopleId: string,
  patch: PersonPatch,
  expectedVersion: number,
  options: MutationOptions & { referenceImage?: string } = {},
): Promise<MutationOutcome> {
  const source = options.source ?? "api";
  const currentRow = await getRow(db, peopleId, true);
  if (!currentRow) throw notFound();

  const currentVersion = Number(currentRow.version);
  if (currentVersion !== expectedVersion) throw versionConflict(currentVersion);
  if (currentRow.deleted_at) throw notFound();

  const current = rowToPerson(currentRow);
  if (options.referenceImage && current.image.srcs.includes(options.referenceImage)) {
    return { record: rowToRecord(currentRow), changeId: null };
  }
  const srcs = options.referenceImage ? [...current.image.srcs, options.referenceImage] : current.image.srcs;
  const merged = {
    ...current,
    ...(patch.age === undefined ? {} : { age: patch.age === null ? undefined : patch.age }),
    ...(patch.is_web === undefined ? {} : { is_web: patch.is_web }),
    ...(patch.is_warrior === undefined ? {} : { is_warrior: patch.is_warrior }),
    ...(patch.is_multiverse === undefined ? {} : { is_multiverse: patch.is_multiverse }),
    ...(patch.role === undefined ? {} : { role: patch.role }),
    ...(patch.is_style === undefined ? {} : { is_style: patch.is_style }),
    ...(patch.is_drama === undefined ? {} : { is_drama: patch.is_drama }),
    th_info: patch.th_info ? mergeInfo(current.th_info, patch.th_info) : current.th_info,
    en_info: patch.en_info ? mergeInfo(current.en_info, patch.en_info) : current.en_info,
  };

  const validated = validateMergedPerson({
    people_id: current.people_id,
    gendercide: current.gendercide,
    age: merged.age,
    is_web: merged.is_web,
    is_warrior: merged.is_warrior,
    is_multiverse: merged.is_multiverse,
    role: merged.role,
    is_style: merged.is_style,
    is_drama: merged.is_drama,
    th_info: merged.th_info,
    en_info: merged.en_info,
  });
  const keys = personNameKeys(validated);
  await ensureNoDuplicateNames(db, keys, peopleId);

  const next = toPersonObject({
    ...personFromInput(current.id, validated),
    image: { count: srcs.length, srcs },
  });
  const changedFields = computeChangedFields(current, next);
  const now = nowIso();
  const newVersion = currentVersion + 1;
  const previousSnapshot = personSnapshot(current);

  const statements = [
    db
      .prepare(
        `UPDATE population
         SET age = ?, is_web = ?, is_warrior = ?, is_multiverse = ?, role = ?,
             is_style = ?, is_drama = ?, th_info = ?, en_info = ?, image = ?,
             th_name_key = ?, en_name_key = ?, name_key_version = version + 1,
             version = version + 1, updated_at = ?
         WHERE people_id = ? AND version = ? AND deleted_at IS NULL`,
      )
      .bind(
        validated.age ?? null,
        flag(validated.is_web),
        flag(validated.is_warrior),
        flag(validated.is_multiverse),
        validated.role,
        flag(validated.is_style),
        flag(validated.is_drama),
         serializeInfo(validated.th_info),
         serializeInfo(validated.en_info),
         JSON.stringify(next.image),
         keys.th,
         keys.en,
        now,
        peopleId,
        expectedVersion,
      ),
    db
      .prepare(
        `INSERT INTO change_log (
          people_id, operation, version, snapshot, previous_snapshot, changed_fields,
          operation_id, source, created_at
        )
        SELECT people_id, 'update', version, ${PERSON_SNAPSHOT_SQL}, ?, ?, ?, ?, ?
        FROM population
        WHERE people_id = ? AND version = ? AND changes() = 1`,
      )
      .bind(
        previousSnapshot,
        JSON.stringify(changedFields),
        options.operationId ?? null,
        source,
        now,
        peopleId,
        newVersion,
      ),
  ];

  if (options.operationId) {
    statements.push(
      db
        .prepare(
          `INSERT INTO sync_operations (
            operation_id, people_id, action, status, version, change_id, error_code, created_at
          )
          SELECT ?, people_id, 'upsert', 'applied', version,
            (SELECT MAX(id) FROM change_log WHERE people_id = ?),
            NULL, ?
          FROM population
          WHERE people_id = ? AND version = ? AND changes() = 1`,
        )
        .bind(options.operationId, peopleId, now, peopleId, newVersion),
    );
  }

  statements.push(
    db.prepare("SELECT * FROM population WHERE people_id = ?").bind(peopleId),
  );

  try {
    const results = await db.batch(statements);
    if (Number(results[0]?.meta.changes ?? 0) === 0) {
      const latest = await getRow(db, peopleId, true);
      if (!latest) throw notFound();
      throw versionConflict(Number(latest.version));
    }

    const selectIndex = statements.length - 1;
    const row = results[selectIndex]?.results[0] as PopulationRow | undefined;
    if (!row) throw new Error("Updated person could not be read back.");
    const changeId = Number(results[1]?.meta.last_row_id ?? 0) || null;
    return { record: rowToRecord(row), changeId };
  } catch (error) {
    const kind = classifyUniqueConstraint(error);
    if (kind === "th_name" || kind === "en_name") await ensureNoDuplicateNames(db, keys, peopleId);
    if (kind) throwUniqueConflict(kind, { peopleId, gendercide: current.gendercide });
    throw error;
  }
}

export async function deletePerson(
  db: D1Database,
  peopleId: string,
  expectedVersion: number,
  options: MutationOptions = {},
): Promise<MutationOutcome> {
  const source = options.source ?? "api";
  const currentRow = await getRow(db, peopleId, true);
  if (!currentRow) throw notFound();

  const currentVersion = Number(currentRow.version);
  if (currentVersion !== expectedVersion) throw versionConflict(currentVersion);
  if (currentRow.deleted_at) throw notFound();

  const current = rowToPerson(currentRow);
  const now = nowIso();
  const newVersion = currentVersion + 1;
  const previousSnapshot = personSnapshot(current);

  const statements = [
    db
      .prepare(
        `UPDATE population
         SET deleted_at = ?, updated_at = ?, version = version + 1
         WHERE people_id = ? AND version = ? AND deleted_at IS NULL`,
      )
      .bind(now, now, peopleId, expectedVersion),
    db
      .prepare(
        `INSERT INTO change_log (
          people_id, operation, version, snapshot, previous_snapshot, changed_fields,
          operation_id, source, created_at
        )
        SELECT people_id, 'delete', version, ${PERSON_SNAPSHOT_SQL}, ?, ?, ?, ?, ?
        FROM population
        WHERE people_id = ? AND version = ? AND changes() = 1`,
      )
      .bind(
        previousSnapshot,
        JSON.stringify(["deleted_at"]),
        options.operationId ?? null,
        source,
        now,
        peopleId,
        newVersion,
      ),
  ];

  if (options.operationId) {
    statements.push(
      db
        .prepare(
          `INSERT INTO sync_operations (
            operation_id, people_id, action, status, version, change_id, error_code, created_at
          )
          SELECT ?, people_id, 'delete', 'applied', version,
            (SELECT MAX(id) FROM change_log WHERE people_id = ?),
            NULL, ?
          FROM population
          WHERE people_id = ? AND version = ? AND changes() = 1`,
        )
        .bind(options.operationId, peopleId, now, peopleId, newVersion),
    );
  }

  statements.push(
    db.prepare("SELECT * FROM population WHERE people_id = ?").bind(peopleId),
  );

  try {
    const results = await db.batch(statements);
    if (Number(results[0]?.meta.changes ?? 0) === 0) {
      const latest = await getRow(db, peopleId, true);
      if (!latest) throw notFound();
      throw versionConflict(Number(latest.version));
    }

    const selectIndex = statements.length - 1;
    const row = results[selectIndex]?.results[0] as PopulationRow | undefined;
    if (!row) throw new Error("Deleted person could not be read back.");
    const changeId = Number(results[1]?.meta.last_row_id ?? 0) || null;
    return { record: rowToRecord(row), changeId };
  } catch (error) {
    const kind = classifyUniqueConstraint(error);
    if (kind) throwUniqueConflict(kind, { peopleId, gendercide: current.gendercide });
    throw error;
  }
}

export async function getPersonRow(
  db: D1Database,
  peopleId: string,
  includeDeleted = true,
): Promise<PopulationRow | null> {
  return getRow(db, peopleId, includeDeleted);
}

export async function getPerson(
  db: D1Database,
  peopleId: string,
  includeDeleted = false,
): Promise<PersonRecord> {
  const row = await getRow(db, peopleId, includeDeleted);
  if (!row) throw notFound();
  return rowToRecord(row);
}

export async function listPeople(
  db: D1Database,
  query: ListQuery,
): Promise<{ data: PersonRecord[]; pagination: PaginationMeta }> {
  const conditions: string[] = [];
  const bindings: unknown[] = [];

  if (!query.include_deleted) conditions.push("deleted_at IS NULL");

  if (query.project) {
    if (isProject(query.project)) {
      conditions.push(`${PROJECT_FLAGS[query.project]} = 1`);
    } else {
      const role = roleValueSchema.safeParse(query.project);
      if (!role.success) {
        throw new ApiError(400, "INVALID_PROJECT", "Project must be a project flag or a lowercase role slug.");
      }
      conditions.push("role = ?");
      bindings.push(role.data);
    }
  }

  if (query.role !== undefined) {
    conditions.push("role = ?");
    bindings.push(query.role);
  }
  if (query.gender !== undefined) {
    conditions.push("json_extract(en_info, '$.gender') = ?");
    bindings.push(query.gender === "male" ? "Male" : "Female");
  }

  for (const key of ["is_web", "is_warrior", "is_multiverse", "is_style", "is_drama"] as const) {
    const value = query[key];
    if (value !== undefined) {
      conditions.push(`${key} = ?`);
      bindings.push(value ? 1 : 0);
    }
  }

  const where = conditions.length > 0 ? conditions.join(" AND ") : "1 = 1";
  const sortColumn = SORT_COLUMNS[query.sort] ?? SORT_COLUMNS.id;
  const order = query.order === "desc" ? "DESC" : "ASC";
  const offset = (query.page - 1) * query.limit;

  const countStatement = db
    .prepare(`SELECT COUNT(*) AS total FROM population WHERE ${where}`)
    .bind(...bindings);
  const dataStatement = db
    .prepare(
      `SELECT * FROM population
       WHERE ${where}
       ORDER BY ${sortColumn} ${order}, id ${order}
       LIMIT ? OFFSET ?`,
    )
    .bind(...bindings, query.limit, offset);

  const [countResult, dataResult] = await db.batch<{ total: number } | PopulationRow>([
    countStatement,
    dataStatement,
  ]);
  const total = Number((countResult.results[0] as { total?: number } | undefined)?.total ?? 0);
  const rows = dataResult.results as PopulationRow[];

  return {
    data: rows.map((row) => rowToRecord(row)),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      total_pages: total === 0 ? 0 : Math.ceil(total / query.limit),
    },
  };
}

export async function searchPeople(
  db: D1Database,
  query: SearchQuery,
): Promise<{ data: PersonRecord[]; pagination: PaginationMeta }> {
  const conditions: string[] = [];
  const bindings: unknown[] = [];

  if (!query.include_deleted) conditions.push("deleted_at IS NULL");

  const pattern = `%${escapeLike(query.q)}%`;
  const thConditions = [
    "lower(json_extract(th_info, '$.nickname')) LIKE lower(?) ESCAPE '\\'",
    "lower(json_extract(th_info, '$.firstname')) LIKE lower(?) ESCAPE '\\'",
  ];
  const enConditions = [
    "lower(json_extract(en_info, '$.nickname')) LIKE lower(?) ESCAPE '\\'",
    "lower(json_extract(en_info, '$.firstname')) LIKE lower(?) ESCAPE '\\'",
  ];

  if (query.lang === "th") {
    conditions.push(`(${thConditions.join(" OR ")})`);
    bindings.push(pattern, pattern);
  } else if (query.lang === "en") {
    conditions.push(`(${enConditions.join(" OR ")})`);
    bindings.push(pattern, pattern);
  } else {
    conditions.push(`(${[...thConditions, ...enConditions].join(" OR ")})`);
    bindings.push(pattern, pattern, pattern, pattern);
  }

  const where = conditions.join(" AND ");
  const offset = (query.page - 1) * query.limit;
  const countStatement = db
    .prepare(`SELECT COUNT(*) AS total FROM population WHERE ${where}`)
    .bind(...bindings);
  const dataStatement = db
    .prepare(
      `SELECT * FROM population
       WHERE ${where}
       ORDER BY id ASC
       LIMIT ? OFFSET ?`,
    )
    .bind(...bindings, query.limit, offset);

  const [countResult, dataResult] = await db.batch<{ total: number } | PopulationRow>([
    countStatement,
    dataStatement,
  ]);
  const total = Number((countResult.results[0] as { total?: number } | undefined)?.total ?? 0);
  const rows = dataResult.results as PopulationRow[];

  return {
    data: rows.map((row) => rowToRecord(row)),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      total_pages: total === 0 ? 0 : Math.ceil(total / query.limit),
    },
  };
}

export interface Statistics {
  total: number;
  active: number;
  deleted: number;
  by_gender: Array<{ gender: string | null; count: number }>;
  by_role: Array<{ role: string | null; count: number }>;
  by_project: {
    web: number;
    warrior: number;
    multiverse: number;
    style: number;
    drama: number;
  };
  age: {
    min: number | null;
    max: number | null;
    average: number | null;
    known: number;
  };
  latest_change_id: number;
}

export async function getStatistics(db: D1Database): Promise<Statistics> {
  const results = await db.batch([
    db.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS deleted
       FROM population`,
    ),
    db.prepare(
      `SELECT json_extract(en_info, '$.gender') AS gender, COUNT(*) AS count
       FROM population
       WHERE deleted_at IS NULL
       GROUP BY gender
       ORDER BY gender`,
    ),
    db.prepare(
      `SELECT role, COUNT(*) AS count
       FROM population
       WHERE deleted_at IS NULL
       GROUP BY role
       ORDER BY role`,
    ),
    db.prepare(
      `SELECT SUM(is_web) AS web, SUM(is_warrior) AS warrior,
              SUM(is_multiverse) AS multiverse, SUM(is_style) AS style,
              SUM(is_drama) AS drama
       FROM population
       WHERE deleted_at IS NULL`,
    ),
    db.prepare(
      `SELECT MIN(age) AS min, MAX(age) AS max, AVG(age) AS average, COUNT(age) AS known
       FROM population
       WHERE deleted_at IS NULL AND age IS NOT NULL`,
    ),
    db.prepare("SELECT COALESCE(MAX(id), 0) AS latest_change_id FROM change_log"),
  ]);

  const totals = (results[0].results[0] ?? {}) as {
    total?: number;
    active?: number;
    deleted?: number;
  };
  const genderRows = results[1].results as Array<{ gender: string | null; count: number }>;
  const roleRows = results[2].results as Array<{ role: string | null; count: number }>;
  const project = (results[3].results[0] ?? {}) as {
    web?: number | null;
    warrior?: number | null;
    multiverse?: number | null;
    style?: number | null;
    drama?: number | null;
  };
  const age = (results[4].results[0] ?? {}) as {
    min?: number | null;
    max?: number | null;
    average?: number | null;
    known?: number;
  };
  const latest = (results[5].results[0] ?? {}) as { latest_change_id?: number };

  return {
    total: Number(totals.total ?? 0),
    active: Number(totals.active ?? 0),
    deleted: Number(totals.deleted ?? 0),
    by_gender: genderRows.map((row) => ({
      gender: row.gender === null ? null : String(row.gender),
      count: Number(row.count),
    })),
    by_role: roleRows.map((row) => ({
      role: row.role,
      count: Number(row.count),
    })),
    by_project: {
      web: Number(project.web ?? 0),
      warrior: Number(project.warrior ?? 0),
      multiverse: Number(project.multiverse ?? 0),
      style: Number(project.style ?? 0),
      drama: Number(project.drama ?? 0),
    },
    age: {
      min: age.min === null || age.min === undefined ? null : Number(age.min),
      max: age.max === null || age.max === undefined ? null : Number(age.max),
      average:
        age.average === null || age.average === undefined
          ? null
          : Math.round(Number(age.average) * 10) / 10,
      known: Number(age.known ?? 0),
    },
    latest_change_id: Number(latest.latest_change_id ?? 0),
  };
}

export async function getChanges(
  db: D1Database,
  cursor: number,
  limit: number,
): Promise<{ data: PersonRecord[]; cursor: CursorMeta }> {
  const [rowsResult, latestResult] = await db.batch([
    db
      .prepare(
        `WITH latest AS (
          SELECT people_id, MAX(id) AS change_id
          FROM change_log
          WHERE id > ?
          GROUP BY people_id
        )
        SELECT p.*, latest.change_id AS change_id, cl.operation AS change_type
        FROM latest
        JOIN change_log cl ON cl.id = latest.change_id
        JOIN population p ON p.people_id = latest.people_id
        ORDER BY latest.change_id ASC
        LIMIT ?`,
      )
      .bind(cursor, limit + 1),
    db.prepare("SELECT COALESCE(MAX(id), 0) AS latest FROM change_log"),
  ]);

  const allRows = rowsResult.results as PopulationRow[];
  const hasMore = allRows.length > limit;
  const rows = hasMore ? allRows.slice(0, limit) : allRows;
  const latest = Number(
    (latestResult.results[0] as { latest?: number } | undefined)?.latest ?? 0,
  );
  const next = rows.length > 0 ? Number(rows[rows.length - 1].change_id) : cursor;

  return {
    data: rows.map((row) => rowToRecord(row)),
    cursor: { since: cursor, next, latest, has_more: hasMore },
  };
}
