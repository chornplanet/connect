import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import population from "../json/population.json";
import { populationNameSnapshotSql, prepareNameKeyBackfill } from "../src/lib/name-key-backfill";

const [createMigration, apiMigration, ...laterMigrations] = env.TEST_MIGRATIONS;

if (!createMigration || !apiMigration || !laterMigrations.length) {
  throw new Error("Expected the legacy, API, and name-key migrations.");
}

// Replicate the production sequence: create the table, import the legacy JSON
// population, then apply the API migration so it backfills and seeds changes.
await applyD1Migrations(env.DB, [createMigration]);

const existing = await env.DB.prepare("SELECT COUNT(*) AS total FROM population").first<{
  total: number;
}>();
if (Number(existing?.total ?? 0) === 0) {
  const statements = population.map((person) =>
    env.DB.prepare(
      `INSERT INTO population (
        id, people_id, gendercide, age, is_web, is_warrior, is_multiverse, role,
        is_style, is_drama, th_info, en_info
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      person.id,
      person.people_id,
      person.gendercide,
      "age" in person ? person.age : null,
      person.is_web ? 1 : 0,
      person.is_warrior ? 1 : 0,
      person.is_multiverse ? 1 : 0,
      person.role,
      person.is_style ? 1 : 0,
      person.is_drama ? 1 : 0,
      JSON.stringify(person.th_info),
      JSON.stringify(person.en_info),
    ),
  );

  for (let index = 0; index < statements.length; index += 50) {
    await env.DB.batch(statements.slice(index, index + 50));
  }
}

await applyD1Migrations(env.DB, [apiMigration, ...laterMigrations]);
const { results } = await env.DB.prepare(populationNameSnapshotSql).all();
const { statements } = prepareNameKeyBackfill(results);
if (!statements) throw new Error("Fixture contains invalid or colliding normalized names.");
await env.DB.batch(statements.map((sql) => env.DB.prepare(sql)));
