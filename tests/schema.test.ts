import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("Connect schema migrations", () => {
  it("removes retired schema objects and keeps trailer episode relationships", async () => {
    const retired = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'google_indexing'",
    ).all();
    expect(retired.results).toEqual([]);

    const columns = (await env.DB.prepare("PRAGMA table_info(drama_trailers)").all<{
      name: string; type: string; notnull: number; dflt_value: string | null;
    }>()).results;
    expect(columns).toContainEqual(expect.objectContaining({
      name: "parent_id", notnull: 0, dflt_value: null,
    }));
    expect(columns).toContainEqual(expect.objectContaining({
      name: "ep", notnull: 1, dflt_value: "1",
    }));
    expect(columns).toContainEqual(expect.objectContaining({
      name: "publish_plan_date", type: "TEXT", notnull: 0, dflt_value: null,
    }));
    for (const name of ["is_youtube", "is_tiktok", "is_web"]) {
      expect(columns.map((column) => column.name)).not.toContain(name);
    }

    const triggers = (await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'drama_trailers'",
    ).all<{ name: string }>()).results.map(({ name }) => name);
    expect(triggers).toEqual(expect.arrayContaining([
      "drama_trailers_parent_active_insert",
      "drama_trailers_validate_episode_correction",
      "drama_trailers_audit_episode_correction",
    ]));

    const indexes = (await env.DB.prepare("PRAGMA index_list(drama_trailers)").all<{
      name: string; unique: number;
    }>()).results;
    expect(indexes).toContainEqual(expect.objectContaining({
      name: "idx_drama_trailers_parent_ep", unique: 1,
    }));
    expect(indexes).toContainEqual(expect.objectContaining({
      name: "idx_drama_trailers_publish_plan_date", unique: 0,
    }));
    for (const channel of ["youtube", "tiktok", "web"]) {
      expect(indexes.map((index) => index.name)).not.toContain(`idx_drama_trailers_${channel}`);
    }

    const migrations = await env.DB.prepare(
      "SELECT name FROM d1_migrations WHERE name IN (?, ?, ?, ?, ?, ?, ?, ?) ORDER BY name",
    ).bind(
      "0017_google_indexing.sql",
      "0018_remove_google_indexing.sql",
      "0019_drama_trailer_parent_ep.sql",
      "0020_drama_trailer_self_parent_episodes.sql",
      "0021_drama_webp_jobs.sql",
      "0022_drama_trailer_manual_reparent.sql",
      "0027_remove_drama_trailer_publication_flags.sql",
      "0028_drama_trailer_publish_plan_date.sql",
    ).all();
    expect(migrations.results).toEqual([
      { name: "0017_google_indexing.sql" },
      { name: "0018_remove_google_indexing.sql" },
      { name: "0019_drama_trailer_parent_ep.sql" },
      { name: "0020_drama_trailer_self_parent_episodes.sql" },
      { name: "0021_drama_webp_jobs.sql" },
      { name: "0022_drama_trailer_manual_reparent.sql" },
      { name: "0027_remove_drama_trailer_publication_flags.sql" },
      { name: "0028_drama_trailer_publish_plan_date.sql" },
    ]);
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
