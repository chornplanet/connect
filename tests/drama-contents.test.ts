import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import app from "../src/index";
import { dramaContentResult } from "../src/schemas/drama-content.schema";
import { dramaTrailerRecord } from "../src/schemas/drama-trailer.schema";
import { contentPayload, createContentParent, enrichedPayload } from "./drama-content-helpers";
import { api, jsonBody } from "./helpers";

const base = "/v1/drama/contents";
function body(method: string, payload: object, etag?: string) {
  return { ...jsonBody(payload), method, ...(etag && { headers: { "Content-Type": "application/json", "If-Match": etag } }) };
}

async function parent(id: string) {
  const response = await createContentParent(id);
  expect(response.status).toBe(201);
  const { data } = await response.json<{ data: z.infer<typeof dramaTrailerRecord> }>();
  return data;
}

describe("R2 Drama Contents", () => {
  it("applies the removal migration without affecting the other domain tables", async () => {
    const result = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('drama_contents','drama_content_change_log','drama_trailers','population','songs') ORDER BY name").all();
    expect(result.results).toEqual([{ name: "drama_trailers" }, { name: "population" }, { name: "songs" }]);
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });

  it("requires authorization on both routes and fails closed without a bucket binding", async () => {
    const request = (path: string) => `http://localhost${path}`;
    const missingBucket = { ...env, DRAMA_CONTENT_BUCKET: undefined, API_TOKEN: "test-token" };
    expect((await app.request(request(base), {}, missingBucket)).status).toBe(401);
    expect((await app.request(request("/v1/drama/drama_contents/th"), jsonBody(contentPayload("auth-parent")), missingBucket)).status).toBe(401);
    const response = await app.request(request(base), { headers: { Authorization: "Bearer test-token" } }, missingBucket);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "DRAMA_CONTENT_STORAGE_UNAVAILABLE" } });
  });

  it("stores ordered, exact UTF-8 JSON in the bound bucket; verifies partial and complete language availability", async () => {
    const id = "r2-bilingual-parent";
    const { drama_trailer } = await parent(id);
    const th = contentPayload(id);
    const en = contentPayload(id, "en");
    const key = `drama/life-story-${drama_trailer.year + 543}/${id}/th.json`;
    expect(drama_trailer.data_path.th).toBe(`/${key}`);
    expect(drama_trailer.is_cdn_data).toBe(false);
    const draft = await api(`${base}/th?validate_only=true`, jsonBody(th));
    expect(await draft.json()).toEqual({ data: { drama_trailer_id: id, language: "th", object_key: key, valid: true } });
    expect(await env.DRAMA_CONTENT_BUCKET!.head(key)).toBeNull();

    const response = await api("/v1/drama/drama_contents/th", jsonBody(th));
    expect(response.status).toBe(201);
    expect(response.headers.get("Location")).toBe(`${base}/${id}/th`);
    const { data: { story_text, assets, is_cdn_data, ...data } } = await response.json<z.infer<typeof dramaContentResult>>();
    expect(story_text).toMatchObject({ status: "generated", missing: [] });
    expect(assets).toMatchObject({ image: { status: "generated" }, video: { status: "generated" } });
    expect(is_cdn_data).toBe(false);
    const saved = await env.DRAMA_CONTENT_BUCKET!.get(key);
    expect(await saved?.text()).toBe(`${JSON.stringify(enrichedPayload(th), null, 2)}\n`);
    expect(saved?.httpMetadata?.contentType).toBe("application/json; charset=utf-8");
    expect(data).toMatchObject({
      drama_content: th,
      meta: { object_key: key, etag: saved?.etag, uploaded_at: saved?.uploaded.toISOString(), size_bytes: saved?.size },
      publication_tags: {
        website: ["#เรื่องเล่า", "#Artist", "#ChornPlanetDrama"],
        short_video: ["#ใหม่", "#Artist", "#Drama", "#Shorts", "#ChornPlanetDrama"],
      },
    });
    expect(response.headers.get("ETag")).toBe(data.meta.write_etag);
    const readBack = await api(`${base}/${id}/th`);
    expect(readBack.headers.get("ETag")).toBe(data.meta.write_etag);
    expect(readBack.headers.get("Cache-Control")).toBe("no-store, no-transform");
    expect((await api(`${base}/${id}/en`)).status).toBe(404);
    expect((await api(`${base}/en`, jsonBody({ ...en, tags_short: [] }))).status).toBe(400);
    expect(await (await api(`${base}/${id}`)).json()).toMatchObject({
      data: { complete: false, availability: { th: true, en: false }, documents: { th: data, en: null } },
    });
    const english = await api(`${base}/en`, jsonBody(en));
    expect(english.status).toBe(201);
    expect(await english.json()).toMatchObject({
      data: { is_cdn_data: true, assets: { image: { status: "not_modified" }, video: { status: "not_modified" } } },
    });
    expect(await (await api(`${base}/${id}`)).json()).toMatchObject({
      data: { complete: true, is_cdn_data: true, availability: { th: true, en: true }, documents: { th: data, en: { drama_content: enrichedPayload(en) } } },
    });
    const trailer = `/v1/drama_trailers/${id}`;
    expect(await (await api(trailer)).json()).toMatchObject({ data: { drama_trailer: { is_cdn_data: true }, meta: { version: 1 } } });
    const removed = await api(`${base}/${id}/en`, { method: "DELETE", headers: { "If-Match": english.headers.get("ETag")! } });
    expect(await removed.json()).toMatchObject({ data: { is_cdn_data: false } });
    expect(await (await api(trailer)).json()).toMatchObject({ data: { drama_trailer: { is_cdn_data: false } } });
    const restored = await api(`${base}/${id}/en/restore`, { method: "POST", headers: { "If-Match": removed.headers.get("ETag")! } });
    expect(await restored.json()).toMatchObject({ data: { is_cdn_data: true } });
    expect(await (await api(`${base}?drama_trailer_id=${id}&language=th`)).json()).toMatchObject({
      data: [data], pagination: { total: 1 },
    });
    expect(await (await api(`${base}/statistics`)).json()).toMatchObject({
      data: { coverage: { trailers_with_both_languages: 1 } },
    });
    expect((await api(`${base}/search?q=Cafe`)).status).toBe(410);
  });

  it("rejects invalid parents, identities, prose, fields, and hashtags without storing a document", async () => {
    const id = "r2-validation-parent";
    await parent(id);
    const content = contentPayload(id);
    for (const invalid of [
      { drama_trailer_id: "not-a-real-parent" }, { drama_trailer_id: "../r2-validation-parent" },
      { language: "TH" }, { language: "fr" }, { language: "en" }, { id: null }, { quote: "\u0085" },
      { tags: ["#with space"] }, { tags: ["#!!!"] }, { tags_mandatory: ["#Artist"] }, { tags_short: [] },
      { title: undefined }, { music_template: undefined }, { title: "Wrong language title" }, { story: "Unsupported" },
      { category: "Spoofed" }, { cast: "Spoofed" }, { sub_category: "Spoofed" }, { soundtrack: "Spoofed" },
      { title: "Brand Chorn Planet Drama" }, { title: "🎬 Story" }, { music_template: "No credit" },
      { long_story: `${content.long_story}\n${content.music_template}` },
      { short_story: `${content.short_story}\n\n🎵 Old Song — Artist` },
    ]) {
      const response = await api(`${base}/th`, jsonBody({ ...content, ...invalid }));
      expect(response.status, JSON.stringify(invalid)).toBe(400);
    }
    expect(await (await api(`${base}/check-duplicate`, jsonBody({ drama_trailer_id: id, language: "th" }))).json())
      .toMatchObject({ data: { duplicate: false } });
    const path = `/v1/drama/trailers/${id}`;
    expect((await api(path, { method: "DELETE", headers: { "If-Match": '"1"' } })).status).toBe(200);
    expect(await (await api(base, jsonBody(content))).json()).toMatchObject({ error: { code: "INVALID_DRAMA_TRAILER" } });
  });

  it("prevents duplicate writes, stale updates and stale lifecycle requests", async () => {
    const id = "r2-lifecycle-parent";
    await parent(id);
    const content = contentPayload(id);
    const item = `${base}/${id}/th`;
    const responses = await Promise.all([api(base, jsonBody(content)), api(base, jsonBody(content))]);
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
    const created = responses.find(({ status }) => status === 201)!;
    const initial = created.headers.get("ETag")!;
    expect((await api(item, body("PATCH", { quote: "No precondition" }))).status).toBe(428);
    const replacements = await Promise.all([
      api(item, body("PUT", { ...content, quote: "Replacement 1" }, initial)),
      api(item, body("PATCH", { quote: "Replacement 2" }, initial)),
    ]);
    expect(replacements.map(({ status }) => status).sort()).toEqual([200, 409]);
    const updated = replacements.find(({ status }) => status === 200)!;
    const updateTag = updated.headers.get("ETag")!;
    const archived = await api(item, { method: "DELETE", headers: { "If-Match": updateTag } });
    expect(archived.status).toBe(200);
    const { data: deleted } = await archived.json<z.infer<typeof dramaContentResult>>();
    expect(deleted.meta.deleted_at).toEqual(expect.any(String));
    expect((await api(item)).status).toBe(404);
    expect((await api(base, jsonBody(content))).status).toBe(409);
    const restoration = await api(`${item}/restore`, { method: "POST", headers: { "If-Match": deleted.meta.write_etag } });
    expect(restoration.status).toBe(200);
    const { data: restored } = await restoration.json<z.infer<typeof dramaContentResult>>();
    expect(restored).toMatchObject({ drama_content: deleted.drama_content, meta: { deleted_at: null, etag: deleted.meta.etag } });
    expect(restored.meta.write_etag).not.toBe(updateTag);
    expect((await api(item, { method: "DELETE", headers: { "If-Match": updateTag } })).status).toBe(409);
    expect((await api(`/v1/drama/trailers/${id}`, body("PATCH", { year: 2100 }, '"1"'))).status).toBe(409);
  });

  it("reads and restores legacy JSON and upgrades it with a guarded canonical replacement", async () => {
    const id = "legacy-content-parent";
    await parent(id);
    const canonical = contentPayload(id);
    const { title: _title, music_template, ...legacyFields } = canonical;
    const legacy = { ...legacyFields, long_story: `เรื่องเดิม\n\n${music_template}`, short_story: `ฉบับสั้น\n\n${music_template}` };
    const storage = env.DRAMA_CONTENT_BUCKET!;
    const key = `drama/life-story-2569/${id}/th.json`;
    await storage.put(key, JSON.stringify(legacy), { httpMetadata: { contentType: "application/json; charset=utf-8" } });
    const item = `${base}/${id}/th`;
    const active = await api(item);
    expect((await active.json<{ data: object }>()).data).toMatchObject({ drama_content: legacy });
    expect(await (await api(`${base}/${id}`)).json()).toMatchObject({ data: { documents: { th: { drama_content: legacy } } } });
    expect(await (await api(`${base}?drama_trailer_id=${id}`)).json()).toMatchObject({ data: [{ drama_content: legacy }] });
    const oldTag = active.headers.get("ETag")!;
    const patch = await api(item, body("PATCH", { quote: "Still legacy" }, oldTag));
    expect(patch.status).toBe(409);
    expect(await patch.json()).toMatchObject({ error: { code: "DRAMA_CONTENT_MIGRATION_REQUIRED" } });
    const deleted = await api(item, { method: "DELETE", headers: { "If-Match": oldTag } });
    expect(deleted.status).toBe(200);
    const restored = await api(`${item}/restore`, { method: "POST", headers: { "If-Match": deleted.headers.get("ETag")! } });
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ data: { drama_content: legacy, story_text: { status: "migration_required" } } });
    const upgraded = await api(item, body("PUT", canonical, restored.headers.get("ETag")!));
    expect(upgraded.status).toBe(200);
    expect(await upgraded.json()).toMatchObject({ data: { drama_content: canonical, story_text: { status: "generated" } } });
    expect(await (await storage.get(key))?.text()).toBe(`${JSON.stringify(enrichedPayload(canonical), null, 2)}\n`);
  });

  it("serializes parent year changes against first content creation", async () => {
    const id = "r2-year-race";
    const { drama_trailer } = await parent(id);
    const [content, update] = await Promise.all([
      api(base, jsonBody(contentPayload(id))),
      api(`/v1/drama/trailers/${id}`, body("PATCH", { year: 2100 }, '"1"')),
    ]);
    expect(content.status).toBe(201);
    expect([200, 409]).toContain(update.status);
    const year = update.status === 200 ? 2100 : drama_trailer.year;
    const { data } = await (await api(`${base}/${id}/th`)).json<z.infer<typeof dramaContentResult>>();
    expect(data.meta.object_key).toBe(`drama/life-story-${year + 543}/${id}/th.json`);
    const trailer = await (await api(`/v1/drama/trailers/${id}`)).json<{ data: z.infer<typeof dramaTrailerRecord> }>();
    expect(trailer.data.drama_trailer.data_path).toEqual({
      th: `/${data.meta.object_key}`,
      en: `/drama/life-story-${year + 543}/${id}/en.json`,
      story: `/drama/life-story-${year + 543}/${id}/story.txt`,
      image: `/drama/life-story-${year + 543}/${id}/image.json`,
      video: `/drama/life-story-${year + 543}/${id}/video.json`,
    });
  });
});
