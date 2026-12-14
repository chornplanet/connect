import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { contentPayload, createContentParent } from "./drama-content-helpers";
import { api, jsonBody } from "./helpers";

const base = "/v1/drama/contents";
const parent = "/v1/drama/trailers/content-parent";
const content = contentPayload("content-parent");
const item = `${base}/content-parent/th`;
const post = (body: object) => api(base, jsonBody(body));
const get = async (path: string) => (await api(path)).json();
const patch = (fields: object, version = 1) => api(item, {
  ...jsonBody(fields), method: "PATCH", headers: { "If-Match": `"${version}"` },
});
const remove = (version: number) => api(`${item}?version=${version}`, { method: "DELETE" });
const restore = (version: number) => api(`${item}/restore?version=${version}`, { method: "POST" });
const duplicate = () => api(`${base}/check-duplicate`, jsonBody({ drama_trailer_id: "content-parent", language: "th" }));

describe("Drama Contents", () => {
  beforeEach(async () => {
    // This suite's workerd database is isolated from other files, not between cases.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM drama_content_change_log"),
      env.DB.prepare("DELETE FROM drama_contents"),
      env.DB.prepare("DELETE FROM drama_trailer_people WHERE drama_trailer_id IN ('content-parent', 'uncovered-parent')"),
      env.DB.prepare("DELETE FROM drama_trailer_change_log WHERE drama_trailer_id IN ('content-parent', 'uncovered-parent')"),
      env.DB.prepare("DELETE FROM drama_trailers WHERE drama_trailer_id IN ('content-parent', 'uncovered-parent')"),
    ]);
    expect((await createContentParent("content-parent")).status).toBe(201);
  });

  it("applies the additive migration, preserves related records, and round-trips exact publication copy", async () => {
    expect(await env.DB.prepare("SELECT name FROM d1_migrations WHERE name = ?")
      .bind("0007_drama_contents.sql").first()).not.toBeNull();
    const before = await get(parent);
    expect(await (await duplicate()).json()).toMatchObject({ data: { duplicate: false } });
    const created = await post(content);
    expect(created.status).toBe(201);
    expect(created.headers.get("Location")).toBe(item);
    expect(created.headers.get("ETag")).toBe('"1"');
    expect(created.headers.get("X-Record-Version")).toBe("1");
    const record = await created.json<{ data: { drama_content: { id: number } } }>();
    const id = record.data.drama_content.id;
    expect(id).toBeGreaterThan(0);
    expect(record).toMatchObject({ data: {
      drama_content: { ...content, id },
      meta: { version: 1, deleted_at: null, parent_deleted_at: null, created_at: expect.stringMatching(/Z$/), updated_at: expect.stringMatching(/Z$/) },
      publication_tags: {
        website: ["#เรื่องเล่า", "#Artist", "#ChornPlanetDrama"],
        short_video: ["#ใหม่", "#Artist", "#Drama", "#Shorts", "#ChornPlanetDrama"],
      },
    } });
    expect(await get(item)).toEqual(record);
    expect(await get(parent)).toEqual(before);
    expect((await api(`${base}/content-parent/en`)).status).toBe(404);
    const english = contentPayload("content-parent", "en");
    expect(await (await post(english)).json()).toMatchObject({ data: { drama_content: { ...english, id: id + 1 } } });
    expect(await (await duplicate()).json()).toMatchObject({ data: { duplicate: true } });
    expect(await (await post(content)).json()).toMatchObject({ error: { code: "DUPLICATE_DRAMA_CONTENT" } });
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    await expect(env.DB.prepare("DELETE FROM drama_trailers WHERE drama_trailer_id = 'content-parent'").run())
      .rejects.toThrow(/foreign key/i);
    await expect(env.DB.prepare("UPDATE drama_contents SET id = id + 100").run())
      .rejects.toThrow(/IMMUTABLE/);
  });

  it("lists and searches normalized Thai and English text and hashtags with stable pagination", async () => {
    expect((await post(content)).status).toBe(201);
    expect((await post(contentPayload("content-parent", "en"))).status).toBe(201);
    for (const q of ["ความหวัง", "STRASSE", "CAFÉ", "WHAT   WOULD", "#เรื่องเล่า", "#chornplanetdrama", "#SHORTS"]) {
      expect(await get(`${base}/search?${new URLSearchParams({ q, language: "th", drama_trailer_id: "content-parent" })}`))
        .toMatchObject({ data: [{ drama_content: content }], query: { q }, pagination: { total: 1 } });
    }
    expect(await get(`${base}?sort=language&order=asc&limit=1&page=2`)).toMatchObject({
      data: [{ drama_content: content }], pagination: { page: 2, limit: 1, total: 2, total_pages: 2 },
    });
    expect(await get(`${base}?drama_trailer_id=another-parent`)).toMatchObject({ data: [] });
  });

  it.each([
    { id: null }, { language: "TH" }, { language: "fr" }, { quote: " \n\t" }, { long_story: "" },
    { short_story: 7 }, { pinned_comment: null }, { tags: "#single" }, { tags: [7] },
    { tags: ["#"] }, { tags: ["nohash"] }, { tags: ["#line\n"] }, { tags: ["#with\u0085space"] },
    { tags_mandatory: ["#Artist"] }, { tags_short: ["#Artist", "#Drama", "#Drama"] },
    { tags_short: [...content.tags_short, "#TooMany"] },
  ])("rejects invalid fields %j", async (fields) => {
    expect((await post({ ...content, ...fields })).status).toBe(400);
  });

  it("rejects stale writes and invalid merged patches, and restores the original ID", async () => {
    const created = await post(content);
    expect(created.status).toBe(201);
    const { data: { drama_content: { id } } } = await created.json<{ data: { drama_content: { id: number } } }>();
    expect((await api(item, { method: "DELETE" })).status).toBe(428);
    expect((await patch({ language: "en" })).status).toBe(400);
    expect((await patch({ tags_mandatory: ["#ChornPlanetDrama", "#Sixth"] })).status).toBe(400);
    const attempts = await Promise.all([patch({ quote: "First" }), patch({ quote: "Second" })]);
    expect(attempts.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await attempts.find(({ status }) => status === 409)!.json())
      .toMatchObject({ error: { code: "VERSION_CONFLICT", details: { current_version: 2 } } });
    expect((await remove(2)).status).toBe(200);
    expect((await api(item)).status).toBe(404);
    expect(await get(`${item}?include_deleted=true`)).toMatchObject({ data: { meta: { version: 3 } } });
    expect((await post(content)).status).toBe(409);
    expect(await (await duplicate()).json()).toMatchObject({ data: { duplicate: true } });
    expect((await restore(2)).status).toBe(409);
    const restored = await restore(3);
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ data: { drama_content: { id }, meta: { version: 4 } } });
    expect(await (await restore(4)).json()).toMatchObject({ error: { code: "DRAMA_CONTENT_NOT_DELETED" } });
    expect((await env.DB.prepare("SELECT operation, version, drama_content_id FROM drama_content_change_log ORDER BY id").all()).results)
      .toEqual(["create", "update", "delete", "restore"].map((operation, index) =>
        ({ operation, version: index + 1, drama_content_id: id })));
  });

  it("hides children of deleted trailers, preserves versions, and counts publication coverage", async () => {
    expect(await (await post({ ...content, drama_trailer_id: "absent-parent" })).json())
      .toMatchObject({ error: { code: "INVALID_DRAMA_TRAILER" } });
    expect((await createContentParent("uncovered-parent")).status).toBe(201);
    expect((await post(content)).status).toBe(201);
    expect((await post(contentPayload("content-parent", "en"))).status).toBe(201);
    expect(await get(`${base}/statistics`)).toEqual({ data: {
      total: 2, active: 2, deleted: 0, hidden_by_deleted_parent: 0,
      by_language: [{ language: "en", count: 1 }, { language: "th", count: 1 }],
      coverage: {
        trailers_with_content: 1, trailers_with_thai_content: 1, trailers_with_english_content: 1,
        trailers_with_both_languages: 1, active_trailers_without_content: 1,
      },
    } });
    expect((await api(`${parent}?version=1`, { method: "DELETE" })).status).toBe(200);
    expect((await api(item)).status).toBe(404);
    expect(await get(`${base}/search?q=stra`)).toMatchObject({ data: [] });
    expect(await get(base)).toMatchObject({ data: [] });
    expect(await get(`${base}?include_deleted=true`)).toMatchObject({ pagination: { total: 2 } });
    expect(await get(`${item}?include_deleted=true`)).toMatchObject({
      data: { drama_content: content, meta: { version: 1, deleted_at: null, parent_deleted_at: expect.any(String) } },
    });
    expect(await get(`${base}/statistics`)).toMatchObject({ data: {
      total: 2, active: 0, deleted: 0, hidden_by_deleted_parent: 2, by_language: [],
      coverage: { trailers_with_content: 0, active_trailers_without_content: 1 },
    } });
    expect(await (await patch({ quote: "Blocked" })).json()).toMatchObject({ error: { code: "INVALID_DRAMA_TRAILER" } });
    expect((await remove(1)).status).toBe(200);
    expect(await (await restore(2)).json()).toMatchObject({ error: { code: "INVALID_DRAMA_TRAILER" } });
    expect((await api(`${parent}/restore?version=2`, { method: "POST" })).status).toBe(200);
    expect(await get(`${base}/content-parent/en`)).toMatchObject({ data: { meta: { version: 1, parent_deleted_at: null } } });
    expect((await api(item)).status).toBe(404);
    expect((await restore(2)).status).toBe(200);

    expect((await api("/v1/drama/trailers/uncovered-parent?version=1", { method: "DELETE" })).status).toBe(200);
    expect(await (await post(contentPayload("uncovered-parent"))).json())
      .toMatchObject({ error: { code: "INVALID_DRAMA_TRAILER" } });
  });

  it("applies bearer authentication even to explicit deleted reads and writes", async () => {
    for (const path of [base, `${base}/search?q=hello`, `${base}/statistics`, `${item}?include_deleted=true`]) {
      expect((await api(path, {}, null)).status).toBe(401);
    }
    for (const path of [base, `${base}/check-duplicate`, `${item}/restore`]) {
      expect((await api(path, jsonBody(content), "wrong-token")).status).toBe(401);
    }
    for (const method of ["PATCH", "DELETE"]) {
      expect((await api(item, { method }, null)).status).toBe(401);
    }
  });
});
