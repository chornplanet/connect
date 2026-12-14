import { z } from "zod";
import { normalizeNameKey } from "./name-key.ts";

export const populationNameSnapshotSql = `SELECT id, people_id, version, deleted_at,
  json_extract(th_info, '$.nickname') AS th_nickname,
  json_extract(th_info, '$.firstname') AS th_firstname,
  json_extract(en_info, '$.nickname') AS en_nickname,
  json_extract(en_info, '$.firstname') AS en_firstname
FROM population ORDER BY id`;

const snapshot = z.array(z.object({
  id: z.number().int().positive(),
  people_id: z.string().min(1),
  version: z.number().int().positive(),
  deleted_at: z.string().nullable(),
  th_nickname: z.string(),
  th_firstname: z.string(),
  en_nickname: z.string(),
  en_firstname: z.string(),
}));

function sqlText(value: string) {
  // Hex keeps quotes and embedded control characters out of the SQL syntax.
  const bytes = new TextEncoder().encode(value);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `CAST(X'${hex}' AS TEXT)`;
}

export function prepareNameKeyBackfill(input: unknown) {
  const parsed = snapshot.safeParse(input);
  if (!parsed.success) throw new Error("Invalid population name snapshot.");
  const rows = parsed.data.map((row) => ({
    ...row,
    th_key: normalizeNameKey(row.th_nickname, row.th_firstname),
    en_key: normalizeNameKey(row.en_nickname, row.en_firstname),
  }));
  const active = rows.filter((row) => row.deleted_at === null);
  const invalidPeopleIds = rows.filter((row) => !row.th_key || !row.en_key).map((row) => row.people_id);
  const collisions = [];
  for (const field of ["th_info", "en_info"] as const) {
    const groups = new Map<string, string[]>();
    for (const row of active) {
      const key = field === "th_info" ? row.th_key : row.en_key;
      const peopleIds = groups.get(key);
      if (peopleIds) peopleIds.push(row.people_id);
      else groups.set(key, [row.people_id]);
    }
    for (const peopleIds of groups.values()) {
      if (peopleIds.length > 1) collisions.push({ field, people_ids: peopleIds });
    }
  }
  const report = { total: rows.length, active: active.length, deleted: rows.length - active.length,
    collisions, invalid_people_ids: invalidPeopleIds };
  if (collisions.length || invalidPeopleIds.length) return { report, statements: null };

  const statements = [`CREATE TABLE _people_name_key_snapshot (
    id INTEGER PRIMARY KEY, people_id TEXT NOT NULL, version INTEGER NOT NULL, deleted_at TEXT,
    th_nickname TEXT NOT NULL, th_firstname TEXT NOT NULL, en_nickname TEXT NOT NULL, en_firstname TEXT NOT NULL,
    th_key TEXT NOT NULL, en_key TEXT NOT NULL
  )`];
  for (let i = 0; i < rows.length; i += 10) {
    const values = rows.slice(i, i + 10).map((row) => {
      const text = [row.th_nickname, row.th_firstname, row.en_nickname, row.en_firstname, row.th_key, row.en_key];
      return `(${row.id}, ${sqlText(row.people_id)}, ${row.version}, ` +
        `${row.deleted_at === null ? "NULL" : sqlText(row.deleted_at)}, ${text.map(sqlText).join(", ")})`;
    });
    const insert = `INSERT INTO _people_name_key_snapshot VALUES ${values.join(",\n")}`;
    if (insert.length >= 100_000) throw new Error("Name snapshot exceeds the D1 statement size limit.");
    statements.push(insert);
  }

  statements.push(
    `CREATE TABLE _people_name_key_guard (
       snapshot_matches INTEGER NOT NULL CONSTRAINT people_name_snapshot_is_current CHECK (snapshot_matches = 1)
     )`,
    `INSERT INTO _people_name_key_guard
     SELECT (SELECT count(*) FROM population) = (SELECT count(*) FROM _people_name_key_snapshot)
       AND EXISTS (SELECT 1 FROM population_name_key_schema WHERE id = 1)
       AND NOT EXISTS (
         SELECT 1 FROM population AS p LEFT JOIN _people_name_key_snapshot AS s ON p.id = s.id
         WHERE s.id IS NULL OR p.people_id IS NOT s.people_id OR p.version IS NOT s.version
           OR p.deleted_at IS NOT s.deleted_at
           OR json_extract(p.th_info, '$.nickname') IS NOT s.th_nickname
           OR json_extract(p.th_info, '$.firstname') IS NOT s.th_firstname
           OR json_extract(p.en_info, '$.nickname') IS NOT s.en_nickname
           OR json_extract(p.en_info, '$.firstname') IS NOT s.en_firstname
       )`,
    `UPDATE population AS p SET th_name_key = s.th_key, en_name_key = s.en_key, name_key_version = p.version
     FROM _people_name_key_snapshot AS s
     WHERE p.id = s.id
       AND (p.th_name_key IS NOT s.th_key OR p.en_name_key IS NOT s.en_key OR p.name_key_version IS NOT p.version)`,
    "DROP INDEX IF EXISTS idx_population_th_name_active",
    "DROP INDEX IF EXISTS idx_population_en_name_active",
    "UPDATE population_name_key_schema SET ready = 1 WHERE id = 1",
    "DROP TABLE _people_name_key_guard",
    "DROP TABLE _people_name_key_snapshot",
  );
  return { report, statements };
}
