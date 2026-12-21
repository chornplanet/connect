import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import afterTheRain from "./fixtures/after-the-rain.json";
import peopleSeed from "./fixtures/people.seed.json";
import { populationNameSnapshotSql, prepareNameKeyBackfill } from "../src/lib/name-key-backfill";

const [createMigration, apiMigration, ...laterMigrations] = env.TEST_MIGRATIONS;
const roleMigration = laterMigrations.find(({ name }) => name === "0006_drama_trailer_lead_character_role.sql");
const contentMigration = laterMigrations.find(({ name }) => name === "0007_drama_contents.sql");
const dataPathMigration = laterMigrations.find(({ name }) => name === "0009_drama_trailer_data_path.sql");
const storyPathMigration = laterMigrations.find(({ name }) => name === "0010_drama_trailer_story_path.sql");
const cdnMigration = laterMigrations.find(({ name }) => name === "0011_drama_cdn_content.sql");
const pageMigration = laterMigrations.find(({ name }) => name === "0012_drama.sql");
const taxonomyMigration = laterMigrations.find(({ name }) => name === "0026_drama_trailer_content_taxonomy.sql");
const flagsMigration = laterMigrations.find(({ name }) => name === "0027_remove_drama_trailer_publication_flags.sql");
const planDateMigration = laterMigrations.find(({ name }) => name === "0028_drama_trailer_publish_plan_date.sql");
const publicationMigration = laterMigrations.find(({ name }) => name === "0029_drama_trailer_is_published.sql");
const removeMediaFieldsMigration = laterMigrations.find(({ name }) => name === "0030_remove_legacy_drama_media_fields.sql");

if (!createMigration || !apiMigration || !roleMigration || !contentMigration || !dataPathMigration || !storyPathMigration || !cdnMigration || !pageMigration || !taxonomyMigration || !flagsMigration || !planDateMigration || !publicationMigration || !removeMediaFieldsMigration) {
  throw new Error("Expected People and Drama migrations through 0030.");
}

// Seed the original schema to verify that upgrades backfill existing rows
// and add them to the change feed.
await applyD1Migrations(env.DB, [createMigration]);

const existing = await env.DB.prepare("SELECT COUNT(*) AS total FROM population").first<{
  total: number;
}>();
if (Number(existing?.total ?? 0) === 0) {
  const statements = peopleSeed.map((person) =>
    env.DB.prepare(
      `INSERT INTO population (
        id, people_id, gendercide, age, is_web, is_warrior, is_multiverse, role,
        is_style, is_drama, th_info, en_info
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      person.id,
      person.people_id,
      person.gendercide,
      person.age ?? null,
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

const roleMigrationIndex = laterMigrations.indexOf(roleMigration);
await applyD1Migrations(env.DB, [apiMigration, ...laterMigrations.slice(0, roleMigrationIndex)]);

if (!(await env.DB.prepare("SELECT 1 FROM d1_migrations WHERE name = ?").bind(roleMigration.name).first())) {
  const { drama_trailer_id, people_id: [lead], lead_character_role } = afterTheRain;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO population (people_id, gendercide, is_drama, th_info, en_info)
      VALUES (?, 'm9999', 1, '{"nickname":"ทดสอบ","firstname":"บทบาท"}', '{"nickname":"Legacy","firstname":"Role"}')`).bind(lead),
    env.DB.prepare(`INSERT INTO drama_trailers (
      drama_trailer_id, title_th, title_en, year, month, original_news_source, category, sub_category,
      genre, inspiration, plot, storyboard, concluding_remarks, soundtrack, status, is_web,
      title_th_key, title_en_key, search_key, created_at, updated_at
    ) VALUES (?, ?, ?, 2026, 12, '{}', 'natural-disaster', 'flood-recovery', '[]', 'test', ?, ?, 'test',
      '{"song_id":null}', 'published', 1, 'test', 'test', 'test\nnatural-disaster\nflood-recovery', '2026-01-01', '2026-01-01')`)
      .bind(drama_trailer_id, afterTheRain.title_th, afterTheRain.title_en, afterTheRain.plot, JSON.stringify(afterTheRain.storyboard)),
    env.DB.prepare("INSERT INTO drama_trailer_people VALUES (?, ?, 1)").bind(drama_trailer_id, lead),
    env.DB.prepare("UPDATE population SET is_drama = 0 WHERE people_id = ?").bind(lead),
  ]);
  const row = env.DB.prepare("SELECT * FROM drama_trailers WHERE drama_trailer_id = ?").bind(drama_trailer_id);
  const before = await row.first();
  await applyD1Migrations(env.DB, [roleMigration]);
  const withRole = { ...before, lead_character_role: JSON.stringify(lead_character_role) };
  expect(await row.first()).toEqual(withRole);
  await applyD1Migrations(env.DB, [contentMigration]);
  expect(await row.first()).toEqual(withRole);
  expect(await env.DB.prepare("SELECT count(*) AS total FROM drama_contents").first()).toEqual({ total: 0 });
  await applyD1Migrations(env.DB, laterMigrations.slice(laterMigrations.indexOf(contentMigration) + 1,
    laterMigrations.indexOf(dataPathMigration) + 1));
  const paths = {
    th: `/drama/life-story-2569/${drama_trailer_id}/th.json`,
    en: `/drama/life-story-2569/${drama_trailer_id}/en.json`,
  };
  expect(await row.first()).toEqual({ ...withRole, data_path: JSON.stringify(paths) });
  await applyD1Migrations(env.DB, [storyPathMigration]);
  const directory = `/drama/life-story-2569/${drama_trailer_id}`;
  const story = `${directory}/story.txt`;
  expect(await row.first()).toEqual({
    ...withRole, data_path: JSON.stringify({ ...paths, story }),
  });
  await applyD1Migrations(env.DB, [cdnMigration]);
  expect(await row.first()).toEqual({
    ...withRole, is_cdn_data: 0,
    data_path: JSON.stringify({ ...paths, story, image: `${directory}/image.json`, video: `${directory}/video.json` }),
  });
  expect(await env.DB.prepare("SELECT people_id, position FROM drama_trailer_people WHERE drama_trailer_id = ?")
    .bind(drama_trailer_id).first()).toEqual({ people_id: lead, position: 1 });

  const taxonomyIndex = laterMigrations.indexOf(taxonomyMigration);
  await applyD1Migrations(env.DB, laterMigrations.slice(laterMigrations.indexOf(cdnMigration) + 1, taxonomyIndex));
  await env.DB.batch([
    env.DB.prepare(`UPDATE drama_trailers SET is_cdn_data = 1, is_asset_image = 1, is_asset_video = 1,
      foundation_id = 'legacy-foundation', is_base_png = 1, is_created_webp_open_graph = 1, deleted_at = '2026-12-10'
      WHERE drama_trailer_id = ?`).bind(drama_trailer_id),
    env.DB.prepare(`INSERT INTO drama_webp_jobs VALUES (?, 2026, 'running', 123, 'lease', 456, 'detail', 'build', 'hub', 789)`)
      .bind(drama_trailer_id),
    env.DB.prepare(`INSERT INTO drama_trailer_change_log
      (drama_trailer_id, operation, version, snapshot, created_at) VALUES (?, 'create', 1, ?, '2026-01-01')`)
      .bind(drama_trailer_id, JSON.stringify(before)),
    env.DB.prepare("UPDATE sqlite_sequence SET seq = 42 WHERE name = 'drama_trailers'"),
  ]);
  const job = env.DB.prepare("SELECT * FROM drama_webp_jobs WHERE drama_trailer_id = ?").bind(drama_trailer_id);
  const audit = env.DB.prepare("SELECT * FROM drama_trailer_change_log WHERE drama_trailer_id = ?").bind(drama_trailer_id);
  const jobBefore = await job.first();
  const auditBefore = await audit.first();
  const { category, sub_category: _legacySubcategory, ...beforeTaxonomy } = (await row.first())!;
  const changeLegacyCategory = env.DB.prepare("UPDATE drama_trailers SET category = ? WHERE drama_trailer_id = ?");
  await changeLegacyCategory.bind("unmapped", drama_trailer_id).run();
  await expect(applyD1Migrations(env.DB, [taxonomyMigration])).rejects.toThrow(/DRAMA_LEGACY_TAXONOMY_UNMAPPED/);
  expect(await row.first()).toMatchObject({ category: "unmapped" });
  await changeLegacyCategory.bind(category, drama_trailer_id).run();
  await applyD1Migrations(env.DB, [taxonomyMigration]);
  expect(await row.first()).toEqual({
    ...beforeTaxonomy, content_id: "life", sub_category_id: "disaster-and-recovery", publish_date: null,
  });
  await env.DB.prepare(`UPDATE drama_trailers SET is_youtube = 1, is_tiktok = 1, publish_date = '2026-11-10'
    WHERE drama_trailer_id = ?`).bind(drama_trailer_id).run();
  const { is_youtube, is_tiktok, is_web, ...withoutFlags } = (await row.first())!;
  expect([is_youtube, is_tiktok, is_web]).toEqual([1, 1, 1]);
  await applyD1Migrations(env.DB, [flagsMigration]);
  expect(await row.first()).toEqual(withoutFlags);
  await applyD1Migrations(env.DB, [planDateMigration]);
  expect(await row.first()).toEqual({ ...withoutFlags, publish_plan_date: "2026-11-10" });
  await env.DB.prepare("UPDATE drama_trailers SET publish_plan_date = NULL WHERE drama_trailer_id = ?")
    .bind(drama_trailer_id).run();
  await applyD1Migrations(env.DB, [publicationMigration]);
  expect(await row.first()).toEqual({
    ...withoutFlags, publish_plan_date: "2026-11-10", is_base_png: 0, is_published: 0,
  });
  await env.DB.prepare("UPDATE drama_trailers SET publish_plan_date = NULL WHERE drama_trailer_id = ?")
    .bind(drama_trailer_id).run();
  await applyD1Migrations(env.DB, [removeMediaFieldsMigration]);
  const { publish_date: _legacyDate, is_created_webp_open_graph: _legacyReady, ...withoutMediaFields } = withoutFlags;
  expect(await row.first()).toEqual({
    ...withoutMediaFields, publish_plan_date: null, is_base_png: 0, is_published: 0,
  });
  expect(await job.first()).toEqual(jobBefore);
  expect(await audit.first()).toEqual(auditBefore);
  expect(await env.DB.prepare("SELECT people_id, position FROM drama_trailer_people WHERE drama_trailer_id = ?")
    .bind(drama_trailer_id).first()).toEqual({ people_id: lead, position: 1 });
  expect(await env.DB.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'drama_trailers'").first()).toEqual({ seq: 42 });
  expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);

  await env.DB.batch([
    env.DB.prepare("DELETE FROM drama_webp_jobs WHERE drama_trailer_id = ?").bind(drama_trailer_id),
    env.DB.prepare("DELETE FROM drama_trailer_change_log WHERE drama_trailer_id = ?").bind(drama_trailer_id),
    env.DB.prepare("DELETE FROM drama_trailer_people WHERE drama_trailer_id = ?").bind(drama_trailer_id),
    env.DB.prepare("DELETE FROM drama_trailers WHERE drama_trailer_id = ?").bind(drama_trailer_id),
    env.DB.prepare("DELETE FROM population WHERE people_id = ?").bind(lead),
  ]);
}
await applyD1Migrations(env.DB, laterMigrations.slice(roleMigrationIndex + 1));
const { results } = await env.DB.prepare(populationNameSnapshotSql).all();
const { statements } = prepareNameKeyBackfill(results);
if (!statements) throw new Error("Fixture contains invalid or colliding normalized names.");
await env.DB.batch(statements.map((sql) => env.DB.prepare(sql)));
