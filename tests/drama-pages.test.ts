import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import app from "../src/index";
import { contentPayload, createContentParent } from "./drama-content-helpers";
import en from "./fixtures/drama-page-the-world-of-drama.en.json";
import th from "./fixtures/drama-page-the-world-of-drama.th.json";
import { api, jsonBody } from "./helpers";

const base = "/v1/drama";
const storage = () => env.DRAMA_CONTENT_BUCKET!;

function register(drama_id: string) {
  return api(base, jsonBody({ drama_id }));
}

function write(method: string, etag: string, payload?: object): RequestInit {
  return {
    ...payload && jsonBody(payload),
    method,
    headers: { "If-Match": etag, ...(payload && { "Content-Type": "application/json" }) },
  };
}

describe("Drama Pages", () => {
  it("registers annual pages and keeps their documents separate from trailer contents", async () => {
    const trailer = "annual-page-neighbor";
    expect((await createContentParent(trailer)).status).toBe(201);
    const trailerContent = contentPayload(trailer);
    expect((await api(`${base}/contents/th`, jsonBody(trailerContent))).status).toBe(201);

    for (const id of ["life-story-2569", "life-story-2570"]) {
      const page = await register(id);
      expect(page.status).toBe(201);
      const data_path = { th: `/drama/${id}/th.json`, en: `/drama/${id}/en.json` };
      expect(await page.json()).toMatchObject({ data: { drama: { drama_id: id, data_path, is_cdn: false } } });
      for (const document of [{ ...th, drama_id: id }, { ...en, drama_id: id }] as const) {
        const path = `${base}/${id}/${document.language}`;
        const write = await api(path, jsonBody(document));
        expect(write.status).toBe(201);
        expect(await (await api(path)).json()).toMatchObject({ data: { document } });
      }
      expect(await (await api(`${base}/${id}`)).json()).toMatchObject({ data: { drama: { is_cdn: true } } });
    }

    expect(await (await api(`${base}/contents`)).json()).toMatchObject({
      data: [{ drama_content: trailerContent, meta: { object_key: `drama/life-story-2569/${trailer}/th.json` } }],
      pagination: { total: 1 },
    });
  });

  it("registers one immutable D1 row and stores the supplied language documents at the generated paths", async () => {
    const id = en.drama_id;
    const item = `${base}/${id}`;
    const row = await register(id);
    expect(row.status).toBe(201);
    expect(row.headers.get("Location")).toBe(item);
    const data_path = { th: `/drama/${id}/th.json`, en: `/drama/${id}/en.json` };
    const created = await row.json();
    expect(created).toMatchObject({ data: { drama: { id: expect.any(Number), drama_id: id, data_path, is_cdn: false }, meta: { version: 1 } } });
    expect((await register(id)).status).toBe(409);
    expect((await api(`${item}/th`)).status).toBe(404);

    for (const [language, document, is_cdn] of [["en", en, false], ["th", th, true]] as const) {
      const response = await api(`${item}/${language}`, jsonBody(document));
      expect(response.status).toBe(201);
      const key = data_path[language].slice(1);
      const tag = response.headers.get("ETag");
      expect(response.headers.get("Location")).toBe(`${item}/${language}`);
      expect(await response.json()).toMatchObject({ data: { document, is_cdn, meta: { object_key: key, write_etag: tag } } });
      const saved = await storage().get(key);
      expect(saved?.httpMetadata?.contentType).toBe("application/json; charset=utf-8");
      expect(await saved?.text()).toBe(`${JSON.stringify(document, null, 2)}\n`);
      const read = await api(`${item}/${language}`);
      expect(read.headers.get("ETag")).toBe(tag);
      expect(read.headers.get("Cache-Control")).toBe("no-store, no-transform");
      expect(await read.json()).toMatchObject({ data: { document } });
      expect(await (await api(item)).json()).toMatchObject({ data: { drama: { is_cdn }, meta: { version: 1 } } });
    }
    expect(await (await api(`${base}?is_cdn=true&sort=drama_id&order=desc&limit=1`)).json()).toMatchObject({
      data: [{ drama: { drama_id: id, is_cdn: true } }], pagination: { page: 1, limit: 1 },
    });
    const rowInD1 = await env.DB.prepare("SELECT data_path, is_cdn FROM drama WHERE drama_id = ?").bind(id).first();
    expect(rowInD1).toEqual({ data_path: JSON.stringify(data_path), is_cdn: 1 });
    await expect(env.DB.prepare("UPDATE drama SET drama_id = 'different-id' WHERE drama_id = ?").bind(id).run())
      .rejects.toThrow("DRAMA_PAGE_ID_IMMUTABLE");
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });

  it("guards document updates and both soft-delete lifecycles", async () => {
    const id = "page-lifecycle";
    const item = `${base}/${id}`;
    const english = { ...en, drama_id: id };
    const thai = { ...th, drama_id: id };
    await register(id);
    const writes = await Promise.all([
      api(`${item}/en`, jsonBody(english)), api(`${item}/en`, jsonBody(english)), api(`${item}/th`, jsonBody(thai)),
    ]);
    expect(writes.map(({ status }) => status).sort()).toEqual([201, 201, 409]);
    const path = `${item}/en`;
    const initialTag = (await api(path)).headers.get("ETag")!;
    expect((await api(path, { ...jsonBody({ page_title: "New title" }), method: "PATCH" })).status).toBe(428);
    const updates = await Promise.all([
      api(path, write("PUT", initialTag, { ...english, page_title: "Replaced title" })),
      api(path, write("PATCH", initialTag, { page_title: "Patched title" })),
    ]);
    expect(updates.map(({ status }) => status).sort()).toEqual([200, 409]);
    const updateTag = updates.find(({ status }) => status === 200)!.headers.get("ETag")!;
    const deleted = await api(path, write("DELETE", updateTag));
    expect(await deleted.json()).toMatchObject({ data: { is_cdn: false, meta: { deleted_at: expect.any(String) } } });
    expect((await api(path)).status).toBe(404);
    expect((await api(path, jsonBody(english))).status).toBe(409);
    const deletedTag = (await api(`${path}?include_deleted=true`)).headers.get("ETag")!;
    expect(deletedTag).not.toBe(updateTag);
    const restored = await api(`${path}/restore`, write("POST", deletedTag));
    expect(await restored.json()).toMatchObject({ data: { is_cdn: true, meta: { deleted_at: null } } });
    expect((await api(path, write("DELETE", updateTag))).status).toBe(409);

    expect((await api(item, { method: "DELETE" })).status).toBe(428);
    expect(await (await api(item, write("DELETE", '"1"'))).json())
      .toMatchObject({ data: { drama: { is_cdn: false }, meta: { version: 2 } } });
    expect((await api(item)).status).toBe(404);
    expect((await api(path)).status).toBe(404);
    expect((await api(path, jsonBody(english))).status).toBe(404);
    expect(await (await api(`${path}?include_deleted=true`)).json())
      .toMatchObject({ data: { meta: { parent_deleted_at: expect.any(String) } } });
    expect((await api(`${item}/restore`, write("POST", '"1"'))).status).toBe(409);
    expect(await (await api(`${item}/restore?version=2`, { method: "POST" })).json())
      .toMatchObject({ data: { drama: { is_cdn: true }, meta: { version: 3, deleted_at: null } } });
    const audit = await env.DB.prepare(`SELECT operation, version, json_extract(snapshot, '$.is_cdn') AS is_cdn
      FROM drama_change_log WHERE drama_id = ? ORDER BY version`).bind(id).all();
    expect(audit.results).toEqual([
      { operation: "create", version: 1, is_cdn: 0 },
      { operation: "delete", version: 2, is_cdn: 0 },
      { operation: "restore", version: 3, is_cdn: 1 },
    ]);
  });

  it("validates the entire payload, protects existing route families, and requires authentication", async () => {
    const id = "page-validation";
    const path = `${base}/${id}/en`;
    const content = { ...en, drama_id: id };
    expect((await api(base, {}, null)).status).toBe(401);
    expect((await api(path, jsonBody(content), null)).status).toBe(401);
    expect((await api(path, jsonBody(content))).status).toBe(404);
    for (const invalid of ["trailers", "contents", "drama_contents", "a/b", "abc\n"]) {
      expect((await register(invalid)).status, invalid).toBe(400);
    }
    expect((await api(`${base}/trailers`)).status).toBe(200);
    expect((await api(`${base}/contents/search`)).status).toBe(410);
    expect((await api("/v1/songs")).status).toBe(200);
    expect((await api(base, jsonBody({ drama_id: id, is_cdn: true }))).status).toBe(400);
    await register(id);
    for (const invalid of [
      { language: "th" }, { drama_id: "other-page" }, { data_path: {} }, { page_title: "\u0085" },
      { meta_data: { title: "Missing description" } },
      { hero: { ...content.hero, soft_texts: [] } },
      ...["javascript:alert(1)", "//example.com", "/\\example.com"].map((href) => ({
        hero: { ...content.hero, primary_cta: { label: "CTA", href } },
      })),
    ]) {
      expect((await api(path, jsonBody({ ...content, ...invalid }))).status, JSON.stringify(invalid)).toBe(400);
    }
    expect((await api(path, jsonBody({ ...content, page_title: "x".repeat(512 * 1024) }))).status).toBe(413);
    expect(await storage().head(`drama/${id}/en.json`)).toBeNull();
    const missingBucket = { ...env, DRAMA_CONTENT_BUCKET: undefined, API_TOKEN: "test-token" };
    const unavailable = await app.request(`http://localhost${path}`, { headers: { Authorization: "Bearer test-token" } }, missingBucket);
    expect(unavailable.status).toBe(503);
  });

  it("does not mark a corrupt sibling as ready and reconciles an interrupted readiness update", async () => {
    const id = "page-readiness-retry";
    const item = `${base}/${id}`;
    const thai = { ...th, drama_id: id };
    await register(id);
    const key = `drama/${id}/en.json`;
    await storage().put(key, JSON.stringify(en)); // Wrong drama_id for this R2 key.
    expect(await (await api(`${item}/th`, jsonBody(thai))).json()).toMatchObject({ data: { is_cdn: false } });
    expect((await api(`${item}/en`)).status).toBe(502);
    await storage().delete(key);

    await env.DB.prepare(`CREATE TRIGGER test_reject_ready BEFORE UPDATE OF is_cdn ON drama
      WHEN NEW.drama_id = 'page-readiness-retry' AND NEW.is_cdn = 1
      BEGIN SELECT RAISE(ABORT, 'test readiness failure'); END`).run();
    const english = { ...en, drama_id: id };
    try {
      const unavailable = await api(`${item}/en`, jsonBody(english));
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toMatchObject({ error: { code: "DRAMA_PAGE_READINESS_UNAVAILABLE" } });
      expect(await (await api(`${item}/en`)).json()).toMatchObject({ data: { document: english } });
      expect(await (await api(item)).json()).toMatchObject({ data: { drama: { is_cdn: false } } });
    } finally {
      await env.DB.prepare("DROP TRIGGER test_reject_ready").run();
    }
    const savedVersion = (await storage().head(key))?.version;
    expect((await api(`${item}/en`, jsonBody(english))).status).toBe(409);
    expect((await storage().head(key))?.version).toBe(savedVersion);
    expect(await (await api(item)).json()).toMatchObject({ data: { drama: { is_cdn: true } } });
  });
});
