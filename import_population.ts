import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

type PersonInfo = {
  nickname: string;
  firstname: string;
  gender: string;
  mean: string | null;
  personality?: string;
  motivation?: string;
};

type PopulationRow = {
  id: number;
  people_id: string;
  gendercide: string;
  age?: number;
  is_web: boolean;
  is_warrior: boolean;
  is_multiverse: boolean;
  role: string | null;
  is_style: boolean;
  is_drama: boolean;
  th_info: PersonInfo;
  en_info: PersonInfo;
};

const directory = fileURLToPath(new URL(".", import.meta.url));
const registryPath = join(directory, "json", "population.json");
const outputPath = join(directory, ".wrangler", "population-import.sql");
const columns = [
  "id", "people_id", "gendercide", "age",
  "is_web", "is_warrior", "is_multiverse", "role", "is_style", "is_drama",
  "th_info", "en_info",
] as const;

function sqlText(value: string) {
  return `'${value.replace(/'/g, "''")}'`;
}

function sqlNumber(value: number | undefined) {
  return value === undefined ? "NULL" : String(value);
}

function sqlBoolean(value: boolean) {
  return value ? "1" : "0";
}

function sqlNullableText(value: string | null) {
  return value === null ? "NULL" : sqlText(value);
}

const rows = JSON.parse(readFileSync(registryPath, "utf8")) as PopulationRow[];
assert(Array.isArray(rows) && rows.length, "population.json must contain rows");

const rowIds = new Set<number>();
const peopleIds = new Set<string>();
for (const row of rows) {
  assert(Number.isInteger(row.id) && row.id > 0 && !rowIds.has(row.id), `Invalid or duplicate id: ${row.id}`);
  assert(typeof row.people_id === "string" && row.people_id.trim() && !peopleIds.has(row.people_id),
    `Invalid or duplicate people_id: ${row.people_id}`);
  assert(typeof row.gendercide === "string" && row.gendercide.trim(), `Invalid gendercide: ${row.people_id}`);
  assert(row.age === undefined || (Number.isInteger(row.age) && row.age >= 0), `Invalid age: ${row.people_id}`);
  assert(typeof row.is_web === "boolean" && typeof row.is_warrior === "boolean"
    && typeof row.is_multiverse === "boolean" && typeof row.is_style === "boolean"
    && typeof row.is_drama === "boolean", `Invalid content flags: ${row.people_id}`);
  assert(row.role === null || typeof row.role === "string", `Invalid role: ${row.people_id}`);
  assert(row.th_info && row.en_info, `Missing localized info: ${row.people_id}`);
  rowIds.add(row.id);
  peopleIds.add(row.people_id);
}

const updates = columns
  .filter((column) => column !== "id")
  .map((column) => `${column} = excluded.${column}`)
  .join(", ");

const statements = rows.map((row) => {
  const values = [
    sqlNumber(row.id),
    sqlText(row.people_id),
    sqlText(row.gendercide),
    sqlNumber(row.age),
    sqlBoolean(row.is_web),
    sqlBoolean(row.is_warrior),
    sqlBoolean(row.is_multiverse),
    sqlNullableText(row.role),
    sqlBoolean(row.is_style),
    sqlBoolean(row.is_drama),
    sqlText(JSON.stringify(row.th_info)),
    sqlText(JSON.stringify(row.en_info)),
  ];
  return `INSERT INTO population (${columns.join(", ")}) VALUES (${values.join(", ")}) ON CONFLICT(id) DO UPDATE SET ${updates};`;
});

mkdirSync(join(directory, ".wrangler"), { recursive: true });
writeFileSync(
  outputPath,
  `-- Generated from json/population.json by import_population.ts.\n${statements.join("\n")}\n`,
);
console.log(`Wrote ${rows.length} population rows to ${outputPath}`);
