import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { formatDramaStoryText } from "../src/lib/drama-story-text";
import { dramaContentResult } from "../src/schemas/drama-content.schema";
import { createDramaContent } from "../src/services/drama-content.service";
import { contentPayload, createContentParent, enrichedPayload } from "./drama-content-helpers";
import { api, jsonBody } from "./helpers";
import { songPayload } from "./song-helpers";

const collection = "/v1/drama/contents";
const bucket = () => env.DRAMA_CONTENT_BUCKET!;
const folder = (id: string) => `drama/life-story-2569/${id}/`;
const storyKey = (id: string) => `${folder(id)}story.txt`;
const content = (id: string, language: "th" | "en", songTitle?: string) => ({
  ...contentPayload(id, language, songTitle),
  tags: language === "th" ? ["#เรื่องเล่า", "#Mali", "#เรื่องเล่า", "#ChornPlanetDrama"] : ["#English", "#Mali"],
  tags_short: ["#ShortOnly", "#Drama", "#Shorts", "#Hope"],
  tags_mandatory: ["#ChornPlanetDrama"],
});

async function write(response: Response, status: number) {
  const raw = await response.json();
  expect(response.status, JSON.stringify(raw)).toBe(status);
  const { data } = dramaContentResult.parse(raw);
  expect(response.headers.get("ETag")).toBe(data.meta.write_etag);
  return data;
}

async function createSong(songId: string, song_name = songId) {
  const response = await api("/v1/songs", jsonBody(songPayload(songId, { song_name })));
  expect(response.status, await response.text()).toBe(201);
  return songId;
}

function guarded(method: string, etag: string, payload?: object): RequestInit {
  return {
    method,
    headers: { "If-Match": etag, "Content-Type": "application/json" },
    body: payload && JSON.stringify(payload),
  };
}

it("uses the supplied publication fields while preserving Thai prose and emoji", () => {
  const thai = { ...content("story-format", "th"), long_story: "  “ตอนแรก” 🎵\r\rตอนจบ ❤️\r\n" };
  expect(formatDramaStoryText(thai)).toBe(`title:\n${thai.title}\n\nstory:\n\n  “ตอนแรก” 🎵\n\nตอนจบ ❤️\n\n` +
    `${thai.music_template}\n\ntags:\n#เรื่องเล่า #Mali #ChornPlanetDrama\n`);
});

it.each(["th", "en"] as const)("syncs both JSON objects and exact story bytes with %s first", async (first) => {
  const id = `story-order-${first}`;
  const songTitle = `ยังไหว...ไปต่อ (${first})`;
  const songId = await createSong(`song-order-${first}`, songTitle);
  expect((await createContentParent(id, songId)).status).toBe(201);
  const second = first === "th" ? "en" : "th";
  const firstPayload = content(id, first, songTitle);
  const secondPayload = content(id, second, songTitle);

  const draft = await api(`${collection}/${first}?validate_only=true`, jsonBody(firstPayload));
  expect(draft.status).toBe(200);
  expect(await bucket().head(`${folder(id)}${first}.json`)).toBeNull();
  const initial = await write(await api(`${collection}/${first}`, jsonBody(firstPayload)), 201);
  const firstStory = await bucket().head(storyKey(id));
  expect(Boolean(firstStory)).toBe(first === "th");
  expect(await bucket().head(`${folder(id)}${second}.json`)).toBeNull();
  const complete = await write(await api(`${collection}/${second}`, jsonBody(secondPayload)), 201);
  const [thai, english] = first === "th" ? [initial, complete] : [complete, initial];
  expect(thai.story_text).toMatchObject({ status: "generated", missing: [], error: null, object_key: storyKey(id) });
  expect(english.story_text).toBeUndefined();
  const expected = "title:\nหลังฝนยังมีพรุ่งนี้\n\nstory:\n\n  เรื่องเล่า — Straße\n\nใหม่ 🎵\n\n" +
    "🎬 หลังฝนยังมีพรุ่งนี้\nAfter the Rain, There Is Still Tomorrow\n\n" +
    `🎵 ${songTitle} — Mali\n\ntags:\n#เรื่องเล่า #Mali #ChornPlanetDrama\n`;
  const object = (await bucket().get(storyKey(id)))!;
  expect(object.httpMetadata).toMatchObject({ contentType: "text/plain; charset=utf-8", contentLanguage: "th" });
  expect(new Uint8Array(await object.arrayBuffer())).toEqual(new TextEncoder().encode(expected));
  expect(thai.story_text).toMatchObject({ etag: object.etag, size_bytes: object.size });
  if (firstStory) expect(firstStory.version).toBe(object.version);
  for (const language of ["th", "en"] as const) {
    const json = await bucket().get(`${folder(id)}${language}.json`);
    expect(await json?.text()).toBe(`${JSON.stringify(enrichedPayload(content(id, language, songTitle), `${songTitle} — Mali`), null, 2)}\n`);
  }

  expect((await api(`${collection}/${second}`, jsonBody(secondPayload))).status).toBe(409);
  const repeated = await write(await api(`${collection}/${id}/th`, guarded("PUT", thai.meta.write_etag, content(id, "th", songTitle))), 200);
  expect(repeated.story_text).toMatchObject({ status: "not_modified", etag: object.etag });
  expect((await bucket().head(storyKey(id)))?.version).toBe(object.version);
  expect(await (await bucket().get(storyKey(id)))?.text()).toBe(expected);
  expect((await bucket().list({ prefix: folder(id) })).objects.map(({ key }) => key))
    .toEqual(["en.json", "image.json", "story.txt", "th.json", "video.json"].map((name) => `${folder(id)}${name}`));
  expect(await (await api(`${collection}?drama_trailer_id=${id}`)).json()).toMatchObject({ pagination: { total: 2 } });
});

it("serializes simultaneous bilingual writes when the soundtrack already exists", async () => {
  const id = "story-concurrent-languages";
  expect((await createContentParent(id, await createSong("story-concurrent-song"))).status).toBe(201);
  const saved = await Promise.all((["th", "en"] as const).map(async (language) =>
    write(await api(`${collection}/${language}`, jsonBody(content(id, language, "story-concurrent-song"))), 201)));
  expect(saved.map(({ story_text }) => story_text?.status)).toEqual(["generated", undefined]);
  expect(await (await bucket().get(storyKey(id)))?.text()).toContain("🎵 story-concurrent-song — Mali");
});

it("uses stored Thai fields across trailer changes and both language lifecycles", async () => {
  const id = "story-lifecycle";
  const trailer = `/v1/drama/trailers/${id}`;
  const thai = `${collection}/${id}/th`;
  const getStory = async () => (await bucket().get(storyKey(id)))?.text();
  expect((await createContentParent(id)).status).toBe(201);
  const [thaiRecord, englishRecord] = await Promise.all((["th", "en"] as const).map(async (language) =>
    write(await api(`${collection}/${language}`, jsonBody(content(id, language))), 201)));
  expect(thaiRecord.story_text?.status).toBe("generated");
  const before = await getStory();

  const songId = await createSong("story-new-song", "เพลงใหม่");
  const soundtrack = { song_id: songId, music_version: null, selection_reason: null, matching_lyrics: [] };
  expect((await api(trailer, guarded("PATCH", '"1"', { soundtrack, title_en: "Revised English Title" }))).status).toBe(200);
  expect(await getStory()).toBe(before);
  const en = `${collection}/${id}/en`;
  const template = "🎬 หลังฝนยังมีพรุ่งนี้\nRevised English Title\n\n🎵 เพลงใหม่ — Mali";
  expect((await api(thai, guarded("PATCH", thaiRecord.meta.write_etag, { quote: "Stale template" }))).status).toBe(400);
  expect((await api(thai, guarded("PATCH", thaiRecord.meta.write_etag, {
    music_template: template, tags: ["#NoArtist"],
  }))).status).toBe(400);
  const englishUpdate = await write(await api(en, guarded("PATCH", englishRecord.meta.write_etag, {
    title: "Revised English Title", music_template: template, long_story: "New English narrative",
  })), 200);
  expect(englishUpdate.story_text).toBeUndefined();
  expect(await getStory()).toBe(before);
  await write(await api(en, guarded("DELETE", englishUpdate.meta.write_etag)), 200);
  expect(await getStory()).toBe(before);

  const updated = await write(await api(thai, guarded("PATCH", thaiRecord.meta.write_etag, {
    music_template: template, long_story: "ย่อหน้าใหม่\n\n“ก้าวต่อไป”",
  })), 200);
  expect(await getStory()).toContain(`ย่อหน้าใหม่\n\n“ก้าวต่อไป”\n\n${template}`);
  const removed = await write(await api(thai, guarded("DELETE", updated.meta.write_etag)), 200);
  expect(removed.story_text).toMatchObject({ status: "pending", missing: ["th"] });
  expect(await bucket().head(storyKey(id))).toBeNull();
  const restored = await write(await api(`${thai}/restore`, guarded("POST", removed.meta.write_etag)), 200);
  expect(restored.story_text?.status).toBe("generated");
  expect((await api(trailer, guarded("DELETE", '"2"'))).status).toBe(200);
  expect(await bucket().head(storyKey(id))).toBeNull();
  expect(await bucket().head(`${folder(id)}th.json`)).not.toBeNull();
  expect((await api(`${trailer}/restore`, guarded("POST", '"3"'))).status).toBe(200);
  expect(await getStory()).toContain(template);
});

it("keeps verified JSON if derived writes fail and recovers through the existing PUT", async () => {
  const id = "story-r2-failure";
  expect((await createContentParent(id, await createSong("story-failure-song"))).status).toBe(201);
  const storage = bucket();
  const failing = new Proxy(storage, {
    get(target, property, receiver) {
      if (property === "put") {
        const put: R2Bucket["put"] = async (key, value, options) => {
          if (key === storyKey(id) || key === `${folder(id)}image.json`) throw new Error("Simulated R2 write failure");
          return target.put(key, value, options);
        };
        return put;
      }
      const member = Reflect.get(target, property, receiver);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  const th = content(id, "th", "story-failure-song");
  const saved = await createDramaContent({ DB: env.DB, DRAMA_CONTENT_BUCKET: failing }, th);
  expect("story_text" in saved && saved.story_text).toMatchObject({
    status: "failed", error: { code: "DRAMA_STORY_TEXT_SYNC_FAILED" }, object_key: storyKey(id),
  });
  expect(saved).toMatchObject({ is_cdn_data: false, assets: { image: { status: "failed" }, video: { status: "generated" } } });
  expect(await (await storage.get(`${folder(id)}th.json`))?.json()).toEqual(enrichedPayload(th, "story-failure-song — Mali"));
  expect(await storage.head(storyKey(id))).toBeNull();
  const recovered = await write(await api(`${collection}/${id}/th`, guarded("PUT", saved.meta.write_etag, th)), 200);
  expect(recovered.story_text?.status).toBe("generated");
  expect(recovered.assets).toMatchObject({ image: { status: "generated" }, video: { status: "not_modified" } });
  expect(await storage.head(storyKey(id))).not.toBeNull();
});
