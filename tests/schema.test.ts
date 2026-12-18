import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("Connect schema migrations", () => {
  it("removes google_indexing and adds the trailer parent and episode columns", async () => {
    const retired = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'google_indexing'",
    ).all();
    expect(retired.results).toEqual([]);

    const columns = (await env.DB.prepare("PRAGMA table_info(drama_trailers)").all<{
      name: string; notnull: number; dflt_value: string | null;
    }>()).results;
    expect(columns).toContainEqual(expect.objectContaining({
      name: "parent_id", notnull: 0, dflt_value: null,
    }));
    expect(columns).toContainEqual(expect.objectContaining({
      name: "ep", notnull: 1, dflt_value: "1",
    }));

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

    const migrations = await env.DB.prepare(
      "SELECT name FROM d1_migrations WHERE name IN (?, ?, ?, ?, ?, ?) ORDER BY name",
    ).bind(
      "0017_google_indexing.sql",
      "0018_remove_google_indexing.sql",
      "0019_drama_trailer_parent_ep.sql",
      "0020_drama_trailer_self_parent_episodes.sql",
      "0021_drama_webp_jobs.sql",
      "0022_drama_trailer_manual_reparent.sql",
    ).all();
    expect(migrations.results).toEqual([
      { name: "0017_google_indexing.sql" },
      { name: "0018_remove_google_indexing.sql" },
      { name: "0019_drama_trailer_parent_ep.sql" },
      { name: "0020_drama_trailer_self_parent_episodes.sql" },
      { name: "0021_drama_webp_jobs.sql" },
      { name: "0022_drama_trailer_manual_reparent.sql" },
    ]);
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
