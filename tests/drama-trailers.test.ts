import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import reference from "./fixtures/after-the-rain.json";
import peopleSeed from "./fixtures/people.seed.json";
import { api, createPerson, jsonBody } from "./helpers";
import { songPayload } from "./song-helpers";

const base = "/v1/drama/trailers";
const { id: _placeholder, ...trailer } = reference;
const item = `${base}/${trailer.drama_trailer_id}`;
const { song_id } = trailer.soundtrack;
const unselected = { song_id: null, music_version: null, selection_reason: null, matching_lyrics: [] };
const retiredFlags = ["is_youtube", "is_tiktok", "is_web"] as const;

function patch(path: string, version: number, fields: object) {
  return api(path, { ...jsonBody(fields), method: "PATCH", headers: { "If-Match": `"${version}"` } });
}

describe("Drama Trailers", () => {
  beforeAll(async () => {
    // Stand-in records with the exact reference keys in isolated local storage.
    for (const people_id of trailer.people_id) {
      const created = await createPerson(people_id, { people_id, is_drama: true, role: "actor" });
      expect(created.response.status).toBe(201);
    }
    expect((await api("/v1/songs", jsonBody(songPayload(song_id as string, {
      versions: ["Emotional Pop"],
    })))).status).toBe(201);
  });

  it("round-trips the produced reference, searches it, and preserves existing People and Songs", async () => {
    const peopleBefore = await (await api("/v1/people/changes")).json();
    const songsBefore = await (await api("/v1/songs/statistics")).json();
    const created = await api(base, jsonBody(trailer));
    expect(created.status).toBe(201);
    expect(created.headers.get("Location")).toBe(item);
    expect(created.headers.get("ETag")).toBe('"1"');
    const record = await created.json<{ data: { drama_trailer: typeof trailer & { id: number }; meta: { version: number } } }>();
    expect(record.data.drama_trailer).toEqual({
      ...trailer,
      category: "Life",
      sub_category: "Disaster & Recovery",
      publish_plan_date: null,
      parent_id: trailer.drama_trailer_id,
      ep: 1,
      id: expect.any(Number),
      is_cdn_data: false,
      is_asset_image: false,
      is_asset_video: false,
      is_base_png: false,
      is_published: false,
      data_path: {
        th: "/drama/life-story-2569/after-the-rain/th.json",
        en: "/drama/life-story-2569/after-the-rain/en.json",
        story: "/drama/life-story-2569/after-the-rain/story.txt",
        image: "/drama/life-story-2569/after-the-rain/image.json",
        video: "/drama/life-story-2569/after-the-rain/video.json",
      },
    });
    expect(record.data.drama_trailer.id).toBeGreaterThan(0);
    expect(await (await api(item)).json()).toEqual(record);
    expect(await (await api(`/v1/drama_trailers/${trailer.drama_trailer_id}`)).json()).toEqual(record);
    expect(await (await api(`/api/drama/trailers/${trailer.drama_trailer_id}`)).json()).toEqual(record);
    const keys = Object.keys(record.data.drama_trailer);
    expect(keys[keys.indexOf("people_id") + 1]).toBe("lead_character_role");

    const duplicate = await api(`${base}/check-duplicate`, jsonBody({ drama_trailer_id: trailer.drama_trailer_id }));
    expect(await duplicate.json()).toMatchObject({ data: { duplicate: true, conflict: { code: "DUPLICATE_DRAMA_TRAILER_ID" } } });
    expect((await api(base, jsonBody(trailer))).status).toBe(409);
    for (const q of ["หลังฝน", "AFTER   THE RAIN", "after-the-rain", "disaster-and-recovery", "Disaster & Recovery",
      "นักท่องเที่ยว", "ผู้ประกอบการรายย่อย", "ภรรยาวัย"]) {
      expect(await (await api(`${base}/search?${new URLSearchParams({ q })}`)).json())
        .toMatchObject({ data: [record.data], pagination: { total: 1 }, query: { q } });
    }
    expect(await (await api(`${base}?year=2026&month=12&content_id=life&sub_category_id=disaster-and-recovery&genre=social-drama&people_id=phak-phakathon&status=published&limit=1&page=1`)).json())
      .toMatchObject({ data: [record.data], pagination: { page: 1, limit: 1, total: 1, total_pages: 1 } });
    expect(await (await api(`${base}?people_id=phak-phakathon&limit=1&page=2`)).json()).toMatchObject({ data: [] });
    expect(await (await api(`${base}/search?q=after&status=draft`)).json()).toMatchObject({ data: [] });
    expect(await (await api(`${base}/search?q=after&content_id=life&sub_category_id=disaster-and-recovery`)).json())
      .toMatchObject({ data: [record.data] });
    expect(await (await api("/v1/people/changes")).json()).toEqual(peopleBefore);
    expect(await (await api("/v1/songs/statistics")).json()).toEqual(songsBefore);
  });

  it("assigns immutable server-side episodes per self-parented trailer and retains them in audit history", async () => {
    const create = (drama_trailer_id: string, fields: object = {}) => api(base, jsonBody({
      ...trailer, drama_trailer_id, status: "draft", soundtrack: unselected, ...fields,
    }));
    const read = async (response: Response) => (await response.json<{
      data: { drama_trailer: { parent_id: string; ep: number } };
    }>()).data.drama_trailer;

    const implicitRoot = await create("episode-root-implicit");
    expect(implicitRoot.status).toBe(201);
    expect(await read(implicitRoot)).toMatchObject({ parent_id: "episode-root-implicit", ep: 1 });
    const explicitNullRoot = await create("episode-root-null", { parent_id: null });
    expect(explicitNullRoot.status).toBe(201);
    expect(await read(explicitNullRoot)).toMatchObject({ parent_id: "episode-root-null", ep: 1 });
    const explicitSelfRoot = await create("episode-root-self", { parent_id: "episode-root-self" });
    expect(explicitSelfRoot.status).toBe(201);
    expect(await read(explicitSelfRoot)).toMatchObject({ parent_id: "episode-root-self", ep: 1 });

    for (const id of ["episode-parent-a", "episode-parent-b", "episode-parent-c"]) {
      expect((await create(id)).status).toBe(201);
    }
    const first = await create("episode-child-a-one", { parent_id: "episode-parent-a" });
    expect(await read(first)).toMatchObject({ parent_id: "episode-parent-a", ep: 2 });
    const second = await create("episode-child-a-two", { parent_id: "episode-parent-a" });
    expect(await read(second)).toMatchObject({ parent_id: "episode-parent-a", ep: 3 });
    const otherParent = await create("episode-child-b-one", { parent_id: "episode-parent-b" });
    expect(await read(otherParent)).toMatchObject({ parent_id: "episode-parent-b", ep: 2 });

    const concurrent = await Promise.all([
      create("episode-child-c-one", { parent_id: "episode-parent-c" }),
      create("episode-child-c-two", { parent_id: "episode-parent-c" }),
    ]);
    expect(concurrent.map(({ status }) => status)).toEqual([201, 201]);
    expect((await Promise.all(concurrent.map(read))).map(({ ep }) => ep).sort()).toEqual([2, 3]);

    const nested = await create("episode-grandchild-a-one", { parent_id: "episode-child-a-one" });
    expect(await read(nested)).toMatchObject({ parent_id: "episode-child-a-one", ep: 3 });
    const nestedSibling = await create("episode-grandchild-a-two", { parent_id: "episode-child-a-one" });
    expect(await read(nestedSibling)).toMatchObject({ parent_id: "episode-child-a-one", ep: 4 });

    expect((await api(`${base}/episode-child-a-two?version=1`, { method: "DELETE" })).status).toBe(200);
    const third = await create("episode-child-a-three", { parent_id: "episode-parent-a" });
    expect(await read(third)).toMatchObject({ parent_id: "episode-parent-a", ep: 4 });
    expect(await (await api(`${base}/episode-child-a-two?include_deleted=true`)).json())
      .toMatchObject({ data: { drama_trailer: { parent_id: "episode-parent-a", ep: 3 } } });
    expect(await (await api(`${base}/search?q=episode-child-a-three&limit=100`)).json())
      .toMatchObject({ data: [{ drama_trailer: { parent_id: "episode-parent-a", ep: 4 } }] });

    for (const invalid of [{ parent_id: "episode-parent-b" }, { parent_id: null }, { ep: 99 }]) {
      expect((await patch(`${base}/episode-child-a-one`, 1, invalid)).status).toBe(400);
    }
    const updated = await patch(`${base}/episode-child-a-one`, 1, { status: "produced" });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
      data: { drama_trailer: { parent_id: "episode-parent-a", ep: 2 }, meta: { version: 2 } },
    });
    const log = await env.DB.prepare(`SELECT snapshot, previous_snapshot FROM drama_trailer_change_log
      WHERE drama_trailer_id = ? ORDER BY version`).bind("episode-child-a-one").all<{
      snapshot: string; previous_snapshot: string | null;
    }>();
    expect(log.results).toHaveLength(2);
    expect(JSON.parse(log.results[0].snapshot)).toMatchObject({ parent_id: "episode-parent-a", ep: 2 });
    expect(JSON.parse(log.results[1].snapshot)).toMatchObject({ parent_id: "episode-parent-a", ep: 2 });
    expect(JSON.parse(log.results[1].previous_snapshot!)).toMatchObject({ parent_id: "episode-parent-a", ep: 2 });
    await expect(env.DB.prepare("UPDATE drama_trailers SET ep = 3 WHERE drama_trailer_id = ?")
      .bind("episode-child-a-one").run()).rejects.toThrow(/DRAMA_EPISODE_IMMUTABLE/);
    await expect(env.DB.prepare("UPDATE drama_trailers SET parent_id = NULL WHERE drama_trailer_id = ?")
      .bind("episode-child-a-one").run()).rejects.toThrow(/DRAMA_PARENT_INACTIVE/);
    const reparent = (id: string, parent: string, ep: number) =>
      env.DB.prepare("UPDATE drama_trailers SET parent_id = ?, ep = ? WHERE drama_trailer_id = ?").bind(parent, ep, id).run();
    await expect(reparent("episode-parent-a", "episode-grandchild-a-one", 5))
      .rejects.toThrow(/DRAMA_EPISODE_CORRECTION_REQUIRES_ACTIVE_LEAF/);
    await expect(reparent("episode-parent-b", "episode-parent-c", 3))
      .rejects.toThrow(/DRAMA_EPISODE_CORRECTION_REQUIRES_ACTIVE_LEAF/);
    await expect(reparent("episode-child-a-three", "episode-parent-b", 2))
      .rejects.toThrow(/DRAMA_EPISODE_NOT_NEXT/);
    const legacySnapshot = env.DB.prepare(`SELECT snapshot FROM drama_trailer_change_log
      WHERE drama_trailer_id = 'episode-child-a-three' AND version = 1`);
    await env.DB.prepare(`UPDATE drama_trailer_change_log
      SET snapshot = json_remove(json_set(snapshot, '$.is_youtube', json('true'),
        '$.is_tiktok', json('false'), '$.is_web', json('true')), '$.publish_plan_date')
      WHERE drama_trailer_id = 'episode-child-a-three' AND version = 1`).run();
    // Simulate a plan date backfilled after the previous version was written.
    await env.DB.prepare(`UPDATE drama_trailers SET publish_plan_date = '2026-12-20'
      WHERE drama_trailer_id = 'episode-child-a-three'`).run();
    const legacyBefore = await legacySnapshot.first();
    await reparent("episode-child-a-three", "episode-parent-b", 3);
    expect(await (await api(`${base}/episode-child-a-three`)).json()).toMatchObject({
      data: { drama_trailer: { parent_id: "episode-parent-b", ep: 3 }, meta: { version: 2 } },
    });
    const correction = await env.DB.prepare(`SELECT snapshot, previous_snapshot, changed_fields
      FROM drama_trailer_change_log WHERE drama_trailer_id = ? AND version = 2`)
      .bind("episode-child-a-three").first<{ snapshot: string; previous_snapshot: string; changed_fields: string }>();
    expect(JSON.parse(correction!.snapshot)).toMatchObject({ parent_id: "episode-parent-b", ep: 3, publish_plan_date: "2026-12-20" });
    expect(JSON.parse(correction!.previous_snapshot)).toMatchObject({ parent_id: "episode-parent-a", ep: 4, publish_plan_date: "2026-12-20" });
    for (const flag of retiredFlags) {
      expect(JSON.parse(correction!.snapshot)).not.toHaveProperty(flag);
      expect(JSON.parse(correction!.previous_snapshot)).not.toHaveProperty(flag);
    }
    expect(await legacySnapshot.first()).toEqual(legacyBefore);
    expect(JSON.parse(correction!.changed_fields)).toEqual(["parent_id", "ep"]);
  });

  it("uses active taxonomy IDs and rejects retired or read-only publication fields", async () => {
    const id = "trailer-taxonomy-lifecycle";
    const path = `${base}/${id}`;
    const create = (fields: object) => api(base, jsonBody({
      ...trailer, drama_trailer_id: id, soundtrack: unselected, ...fields,
    }));
    const code = async (response: Response, status: number, errorCode: string) => {
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code: errorCode } });
    };
    await code(await create({ content_id: "missing" }), 400, "INVALID_CONTENT_CATEGORY");
    await code(await create({ sub_category_id: "first-love" }), 400, "INVALID_CONTENT_SUBCATEGORY");
    await code(await create({ publish_date: null }), 400, "VALIDATION_ERROR");
    const created = await create({});
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ data: { drama_trailer: { is_published: false } } });

    // Match the original search-key layout that 0026 leaves unchanged.
    await env.DB.prepare("UPDATE drama_trailers SET search_key = ? WHERE drama_trailer_id = ?").bind(
      "หลังฝน\nAfter the Rain\ntrailer-taxonomy-lifecycle\nnatural-disaster\nflood-recovery\nsummary\ninspiration\nplot", id,
    ).run();
    await code(await patch(path, 1, { category: "Love" }), 400, "VALIDATION_ERROR");
    await code(await patch(path, 1, { sub_category: "First Love" }), 400, "VALIDATION_ERROR");
    await code(await patch(path, 1, { content_id: "love" }), 400, "INVALID_CONTENT_SUBCATEGORY");
    await code(await patch(path, 1, { publish_date: "2026-04-31" }), 400, "VALIDATION_ERROR");
    await code(await patch(path, 1, { is_published: true }), 400, "VALIDATION_ERROR");
    expect(await (await patch(path, 1, {
      content_id: "love", sub_category_id: "first-love", publish_plan_date: "2028-02-29",
    })).json()).toMatchObject({ data: { drama_trailer: {
      content_id: "love", sub_category_id: "first-love", category: "Love", sub_category: "First Love", publish_plan_date: "2028-02-29",
    }, meta: { version: 2 } } });
    for (const q of ["natural-disaster", "flood-recovery"]) {
      expect(await (await api(`${base}/search?q=${q}&content_id=love`)).json())
        .toMatchObject({ data: [{ drama_trailer: { drama_trailer_id: id } }] });
    }
    expect(await (await patch(path, 2, { status: "published" })).json())
      .toMatchObject({ data: { drama_trailer: { publish_plan_date: "2028-02-29", is_published: false }, meta: { version: 3 } } });
    expect(await (await patch(path, 3, { publish_plan_date: null })).json())
      .toMatchObject({ data: { drama_trailer: { publish_plan_date: null }, meta: { version: 4 } } });
    for (const query of ["category=Love", "sub_category=first-love", "publish_date=2028-02-29", "sort=publish_date"]) {
      await code(await api(`${base}?${query}`), 400, "VALIDATION_ERROR");
    }

    const subcategory = "/v1/content/subcategories/love/first-love";
    await code(await api(`${subcategory}?version=1`, { method: "DELETE" }), 409, "CONTENT_SUBCATEGORY_IN_USE");
    expect((await api(`${path}?version=4`, { method: "DELETE" })).status).toBe(200);
    expect((await api(`${subcategory}?version=1`, { method: "DELETE" })).status).toBe(200);
    expect(await (await api(`${path}?include_deleted=true`)).json())
      .toMatchObject({ data: { drama_trailer: { category: "Love", sub_category: "First Love", publish_plan_date: null } } });
    await code(await api(`${path}/restore?version=5`, { method: "POST" }), 400, "INVALID_CONTENT_SUBCATEGORY");
    expect((await api(`${subcategory}/restore?version=2`, { method: "POST" })).status).toBe(200);
    expect((await api(`${path}/restore?version=5`, { method: "POST" })).status).toBe(200);
  });

  it("plans, filters, sorts, and clears planned dates independently of publication", async () => {
    const ids = ["schedule-late", "schedule-first", "schedule-same-day", "schedule-unplanned"];
    const [late, first, sameDay, unplanned] = ids;
    const firstDate = "2028-02-29";
    const lateDate = "2028-03-01";
    for (const [index, id] of ids.entries()) {
      const response = await api(base, jsonBody({
        ...trailer, drama_trailer_id: id, soundtrack: unselected, status: "planned",
        publish_plan_date: [lateDate, firstDate, firstDate, undefined][index],
      }));
      expect(response.status).toBe(201);
    }
    const matches = async (query: string) => {
      const response = await api(`${base}/search?q=schedule-&${query}`);
      expect(response.status).toBe(200);
      const { data } = await response.json<{ data: { drama_trailer: { drama_trailer_id: string } }[] }>();
      return data.map(({ drama_trailer }) => drama_trailer.drama_trailer_id);
    };
    expect(await matches(`publish_plan_date=${firstDate}`)).toEqual([first, sameDay]);
    expect(await matches(`publish_plan_date_from=${firstDate}&publish_plan_date_to=${lateDate}&sort=publish_plan_date`))
      .toEqual([first, sameDay, late]);
    expect(await matches(`publish_plan_date_from=${lateDate}`)).toEqual([late]);
    expect(await matches(`publish_plan_date_to=${firstDate}`)).toEqual([first, sameDay]);
    expect(await matches("sort=publish_plan_date")).toEqual([first, sameDay, late, unplanned]);
    expect(await matches("sort=publish_plan_date&order=desc")).toEqual([late, sameDay, first, unplanned]);
    expect(await (await api(`${base}?publish_plan_date=${firstDate}&limit=1&page=2`)).json())
      .toMatchObject({ data: [{ drama_trailer: { drama_trailer_id: sameDay } }], pagination: { total: 2 } });
    for (const query of [`publish_plan_date_from=${lateDate}&publish_plan_date_to=${firstDate}`, "publish_plan_date=2027-02-29"]) {
      const response = await api(`${base}?${query}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    }
    const path = `${base}/${first}`;
    expect((await patch(path, 1, { publish_plan_date: "2028-04-31" })).status).toBe(400);
    await expect(env.DB.prepare("UPDATE drama_trailers SET publish_plan_date = ? WHERE drama_trailer_id = ?")
      .bind("2028-04-31", first).run()).rejects.toThrow(/check constraint/i);
    expect(await (await patch(path, 1, { title_en: "Updated schedule title" })).json())
      .toMatchObject({ data: { drama_trailer: { publish_plan_date: firstDate } } });
    expect(await (await patch(path, 2, { publish_plan_date: null })).json())
      .toMatchObject({ data: { drama_trailer: { publish_plan_date: null, is_published: false, status: "planned" } } });
    const log = await env.DB.prepare(`SELECT changed_fields,
      json_extract(previous_snapshot, '$.publish_plan_date') AS previous_date,
      json_extract(snapshot, '$.publish_plan_date') AS next_date
      FROM drama_trailer_change_log WHERE drama_trailer_id = ? AND version = 3`).bind(first).first();
    expect(log).toEqual({ changed_fields: '["publish_plan_date"]', previous_date: firstDate, next_date: null });
  });

  it("rejects missing and deleted parents and enforces active parents in D1", async () => {
    const create = (drama_trailer_id: string, parent_id: string | null) => api(base, jsonBody({
      ...trailer, drama_trailer_id, status: "draft", soundtrack: unselected, parent_id,
    }));
    const missing = await create("episode-missing-parent-child", "episode-no-such-parent");
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: { code: "INVALID_PARENT_TRAILER" } });
    expect((await api(`${base}/episode-missing-parent-child`)).status).toBe(404);

    expect((await create("episode-self-parent", "episode-self-parent")).status).toBe(201);
    expect((await api(base, jsonBody({
      ...trailer, drama_trailer_id: "episode-deleted-parent", status: "draft", soundtrack: unselected,
    }))).status).toBe(201);
    expect((await api(`${base}/episode-deleted-parent?version=1`, { method: "DELETE" })).status).toBe(200);
    const deletedParent = await create("episode-deleted-parent-child", "episode-deleted-parent");
    expect(deletedParent.status).toBe(400);
    expect(await deletedParent.json()).toMatchObject({ error: { code: "INVALID_PARENT_TRAILER" } });

    const columns = (await env.DB.prepare("PRAGMA table_info(drama_trailers)").all<{ name: string }>()).results
      .map(({ name }) => name).filter((name) => !["id", "drama_trailer_id", "parent_id", "ep"].includes(name));
    for (const [id, parent_id] of [["episode-null-parent-row", null], ["episode-missing-parent-row", "episode-no-such-parent"]]) {
      await expect(env.DB.prepare(`INSERT INTO drama_trailers (drama_trailer_id, parent_id, ep, ${columns.join(", ")})
        SELECT ?, ?, 2, ${columns.join(", ")} FROM drama_trailers WHERE drama_trailer_id = ?`)
        .bind(id, parent_id, trailer.drama_trailer_id).run()).rejects.toThrow(/DRAMA_PARENT_INACTIVE/);
    }
  });

  it("replaces cast atomically and enforces consistent versions and statistics", async () => {
    const path = `${base}/versioned-drama`;
    const created = await api(base, jsonBody({ ...trailer, drama_trailer_id: "versioned-drama", status: "produced" }));
    expect(await created.json()).toMatchObject({ data: { drama_trailer: { status: "produced" } } });
    const reversed = [...trailer.people_id].reverse();
    const leadRole = { th: "เจ้าของร้านอาหารร่วมกับสามี", en: "Restaurant Co-owner" };
    const failed = await patch(path, 1, { people_id: [reversed[0], "missing-cast"], status: "published" });
    expect(await failed.json()).toMatchObject({ error: { code: "INVALID_DRAMA_CAST" } });
    expect(await (await api(path)).json()).toMatchObject({ data: {
      drama_trailer: { people_id: trailer.people_id, status: "produced" }, meta: { version: 1 },
    } });
    expect((await api(path, { method: "DELETE" })).status).toBe(428);
    expect((await patch(path, 1, { drama_trailer_id: "changed-id" })).status).toBe(400);
    expect((await patch(path, 1, { data_path: { th: "/other/th.json", en: "/other/en.json" } })).status).toBe(400);
    expect((await patch(path, 1, { is_cdn_data: true })).status).toBe(400);
    expect((await patch(path, 1, { lead_character_role: { th: leadRole.th } })).status).toBe(400);
    for (const flag of retiredFlags) {
      expect((await patch(path, 1, { [flag]: true })).status).toBe(400);
      expect((await api(`${base}?${flag}=true`)).status).toBe(400);
      expect((await api(`${base}/search?q=after&${flag}=true`)).status).toBe(400);
    }
    const attempts = await Promise.all([
      patch(path, 1, { people_id: reversed, lead_character_role: leadRole, status: "published", publish_plan_date: "2026-12-11" }),
      patch(path, 1, { people_id: reversed, lead_character_role: leadRole, status: "published", publish_plan_date: "2026-12-12" }),
    ]);
    expect(attempts.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = await attempts.find(({ status }) => status === 200)!.json<{ data: { drama_trailer: typeof trailer & { publish_plan_date: string } } }>();
    expect(winner.data.drama_trailer).toMatchObject({ people_id: reversed, lead_character_role: leadRole, status: "published" });
    expect(["2026-12-11", "2026-12-12"]).toContain(winner.data.drama_trailer.publish_plan_date);
    expect(await attempts.find(({ status }) => status === 409)!.json()).toMatchObject({
      error: { code: "VERSION_CONFLICT", details: { current_version: 2 } },
    });

    const beforeDelete = await (await api(`${base}/statistics`)).json<{ data: { active: number; total: number; deleted: number } }>();
    const before = beforeDelete.data;
    expect(before).not.toHaveProperty("publication");
    expect((await api(`${path}?version=2`, { method: "DELETE" })).status).toBe(200);
    expect((await api(path)).status).toBe(404);
    expect(await (await api(`${base}/statistics`)).json()).toMatchObject({ data: {
      active: before.active - 1, total: before.total, deleted: before.deleted + 1,
    } });
    expect(await (await api(`${path}?include_deleted=true`)).json()).toMatchObject({ data: { meta: { version: 3 } } });
    expect((await api(`${path}/restore?version=2`, { method: "POST" })).status).toBe(409);
    expect((await api(`${path}/restore?version=3`, { method: "POST" })).status).toBe(200);
    expect(await (await api(`${base}/statistics`)).json()).toEqual(beforeDelete);
    const log = await env.DB.prepare(`SELECT operation, version FROM drama_trailer_change_log
      WHERE drama_trailer_id = ? ORDER BY version`).bind("versioned-drama").all();
    expect(log.results).toEqual(["create", "update", "delete", "restore"].map((operation, index) => ({ operation, version: index + 1 })));
  });

  it.each([
    { lead_character_role: undefined },
    { lead_character_role: null },
    { lead_character_role: { th: " \t", en: "Vendor" } },
    { lead_character_role: { th: "แม่ค้า", en: 42 } },
    { lead_character_role: { th: "แม่ค้า", en: "Vendor", fr: "Vendeuse" } },
    { lead_people_id: "phak-phakathon" },
    { id: null },
    { month: 13 },
    { year: 0 },
    ...retiredFlags.map((flag) => ({ [flag]: true })),
    { status: "released" },
    { content_id: undefined },
    { sub_category_id: undefined },
    { category: "Life" },
    { sub_category: "Disaster & Recovery" },
    { publish_date: "2026-02-29" },
    { publish_plan_date: "2026-02-29" },
    { people_id: [trailer.people_id[0], trailer.people_id[0]] },
    { people_id: [peopleSeed.find((person) => !person.is_drama)!.people_id] },
    { original_news_source: { ...trailer.original_news_source, link: "file:///source" } },
    { original_news_source: { ...trailer.original_news_source, published_date: "2026-02-29" } },
    { original_news_source: { ...trailer.original_news_source, event_date: "2026-12" } },
    { storyboard: [] },
    { storyboard: [trailer.storyboard[0], trailer.storyboard[0]] },
    { storyboard: [trailer.storyboard[1]] },
    { soundtrack: { ...trailer.soundtrack, song_id: "missing-song" } },
    { soundtrack: { ...trailer.soundtrack, song_id: null } },
    { soundtrack: { ...trailer.soundtrack, matching_lyrics: [{ section: "outro", image_numbers: [11], lyrics: "test" }] } },
    { ep: 1 },
    { parent_id: 7 },
    { parent_id: "Invalid ID" },
  ])("rejects invalid create fields %j", async (fields) => {
    expect((await api(base, jsonBody({ ...trailer, drama_trailer_id: "invalid-drama", ...fields }))).status).toBe(400);
    expect((await api(`${base}/invalid-drama`)).status).toBe(404);
  });

  it("keeps the bilingual role required in D1", async () => {
    const path = "required-role";
    expect((await api(base, jsonBody({ ...trailer, drama_trailer_id: path }))).status).toBe(201);
    const update = env.DB.prepare("UPDATE drama_trailers SET lead_character_role = ? WHERE drama_trailer_id = ?");
    await expect(update.bind(null, path).run()).rejects.toThrow(/DRAMA_LEAD_ROLE_REQUIRED/);
    for (const invalid of [{ th: "แม่ค้า" }, { th: "แม่ค้า", en: "\t\u00a0" }, { th: "แม่ค้า", en: "Vendor", fr: "Vendeuse" }]) {
      await expect(update.bind(JSON.stringify(invalid), path).run()).rejects.toThrow(/check constraint/i);
    }
    const columns = (await env.DB.prepare("PRAGMA table_info(drama_trailers)").all<{ name: string }>()).results
      .map(({ name }) => name).filter((name) => !["id", "drama_trailer_id", "lead_character_role"].includes(name)).join(", ");
    await expect(env.DB.prepare(`INSERT INTO drama_trailers (drama_trailer_id, ${columns})
      SELECT 'missing-role', ${columns} FROM drama_trailers WHERE drama_trailer_id = ?`).bind(path).run())
      .rejects.toThrow(/DRAMA_LEAD_ROLE_REQUIRED/);
  });

  it("checks merged scene references and supports a draft with an unselected song", async () => {
    const path = `${base}/draft-drama`;
    const created = await api(base, jsonBody({
      ...trailer, drama_trailer_id: "draft-drama", status: "draft",
      soundtrack: unselected,
    }));
    expect(created.status).toBe(201);
    expect((await patch(path, 1, { soundtrack: trailer.soundtrack })).status).toBe(200);
    expect((await patch(path, 2, { storyboard: trailer.storyboard.slice(0, 1) })).status).toBe(400);
    expect((await patch(path, 2, { storyboard: trailer.storyboard.slice(0, 1), soundtrack: unselected })).status).toBe(200);
    expect(await (await api(`${base}/statistics`)).json()).toMatchObject({ data: {
      by_year: expect.arrayContaining([{ year: 2026, count: expect.any(Number) }]),
      by_month: expect.arrayContaining([{ month: 12, count: expect.any(Number) }]),
      by_category: expect.arrayContaining([{ content_id: "life", category: "Life", count: expect.any(Number) }]),
      by_sub_category: expect.arrayContaining([{
        content_id: "life", sub_category_id: "disaster-and-recovery", sub_category: "Disaster & Recovery", count: expect.any(Number),
      }]),
      by_status: expect.arrayContaining([{ status: "draft", count: expect.any(Number) }]),
    } });
  });

  it("keeps physical references restricted and blocks edits and restores with an inactive cast or song", async () => {
    const people_id = "retiring-cast";
    const temporarySong = "retiring-song";
    const path = `${base}/retiring-drama`;
    expect((await createPerson(people_id, { people_id, is_drama: true })).response.status).toBe(201);
    expect((await api("/v1/songs", jsonBody(songPayload(temporarySong, { song_name: "Temporary soundtrack" })))).status).toBe(201);
    expect((await api(base, jsonBody({
      ...trailer, drama_trailer_id: "retiring-drama", people_id: [people_id],
      soundtrack: { ...trailer.soundtrack, song_id: temporarySong },
    }))).status).toBe(201);
    await expect(env.DB.prepare("DELETE FROM population WHERE people_id = ?").bind(people_id).run()).rejects.toThrow(/foreign key/i);
    await expect(env.DB.prepare("DELETE FROM songs WHERE song_id = ?").bind(temporarySong).run()).rejects.toThrow(/foreign key/i);
    await expect(env.DB.prepare("UPDATE drama_trailers SET is_asset_image = 2 WHERE drama_trailer_id = 'retiring-drama'").run())
      .rejects.toThrow(/check constraint/i);
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    expect((await api(`/v1/people/${people_id}?version=1`, { method: "DELETE" })).status).toBe(200);
    expect((await patch(path, 1, { status: "archived" })).status).toBe(400);
    expect((await api(`${path}?version=1`, { method: "DELETE" })).status).toBe(200);
    expect(await (await api(`${path}/restore?version=2`, { method: "POST" })).json())
      .toMatchObject({ error: { code: "INVALID_DRAMA_CAST" } });
    expect((await api(`/v1/songs/${temporarySong}?version=1`, { method: "DELETE" })).status).toBe(200);
    expect(await (await api(`${path}/restore?version=2`, { method: "POST" })).json())
      .toMatchObject({ error: { code: "INVALID_SONG" } });
  });

  it("requires the existing REST credential on collection, item, and mutation routes", async () => {
    for (const path of [base, item, `${base}/search`, `${base}/statistics`, "/api/drama/trailers"]) {
      expect((await api(path, {}, null)).status).toBe(401);
    }
    expect((await api(base, jsonBody(trailer), "wrong-token")).status).toBe(401);
    expect((await api(`${base}/check-duplicate`, jsonBody({ drama_trailer_id: "new-drama" }), null)).status).toBe(401);
  });
});
