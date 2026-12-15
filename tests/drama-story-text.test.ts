import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { formatDramaStoryText } from "../src/lib/drama-story-text";
import { dramaContentResult } from "../src/schemas/drama-content.schema";
import { createDramaContent } from "../src/services/drama-content.service";
import { contentPayload, createContentParent } from "./drama-content-helpers";
import { api, jsonBody } from "./helpers";
import { songPayload } from "./song-helpers";

const collection = "/v1/drama/contents";
const bucket = () => env.DRAMA_CONTENT_BUCKET!;
const folder = (id: string) => `drama/life-story-2569/${id}/`;
const storyKey = (id: string) => `${folder(id)}story.txt`;
const content = (id: string, language: "th" | "en") => ({
  ...contentPayload(id, language),
  language,
  tags: language === "th" ? ["#เรื่องเล่า", "#Mali", "#เรื่องเล่า"] : ["#English", "#Mali"],
  tags_short: ["#ShortOnly", "#Mali", "#Drama", "#Shorts"],
  tags_mandatory: ["#ChornPlanetDrama", "#Mali"],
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

it("replaces an old publication header and footer while preserving Thai prose and emoji", () => {
  const longStory = "title:\r\nชื่อเก่า\r\n\r\nstory:\r\n\r\n  “ตอนแรก” 🎵\r\rตอนจบ ❤️\r\n\r\n" +
    "🎬 ชื่อเก่า\r\nOld title\r\n\r\n🎵 เพลงเก่า — Artist\r\n\r\ntags:\r\n#Old\r\n";
  const inputs = { titleTh: "ชื่อใหม่", titleEn: "New title", songTitle: "เพลงใหม่", artist: "Mali", tags: ["#ใหม่"] };
  const expected = "title:\nชื่อใหม่\n\nstory:\n\n  “ตอนแรก” 🎵\n\nตอนจบ ❤️\n\n" +
    "🎬 ชื่อใหม่\nNew title\n\n🎵 เพลงใหม่ — Mali\n\ntags:\n#ใหม่\n";
  expect(formatDramaStoryText({ ...inputs, longStory })).toBe(expected);
  expect(formatDramaStoryText({ ...inputs, longStory: expected })).toBe(expected);
  expect(formatDramaStoryText({ ...inputs, longStory: "“เรื่อง”\n\n🎵 เพลงเดิม — Artist" }))
    .toContain("“เรื่อง”\n\n🎬 ชื่อใหม่");
  expect(formatDramaStoryText({ ...inputs, longStory: "“เรื่อง”\n\n🎬 ชื่อเดิม" }))
    .toContain("“เรื่อง”\n\n🎬 ชื่อใหม่");
});

it.each(["th", "en"] as const)("syncs both JSON objects and exact story bytes with %s first", async (first) => {
  const id = `story-order-${first}`;
  const songTitle = `ยังไหว...ไปต่อ (${first})`;
  const songId = await createSong(`song-order-${first}`, songTitle);
  expect((await createContentParent(id, songId)).status).toBe(201);
  const second = first === "th" ? "en" : "th";
  const firstPayload = content(id, first);
  const secondPayload = content(id, second);

  const draft = await api(`${collection}/${first}?validate_only=true`, jsonBody(firstPayload));
  expect(draft.status).toBe(200);
  expect(await bucket().head(`${folder(id)}${first}.json`)).toBeNull();
  const initial = await write(await api(`${collection}/${first}`, jsonBody(firstPayload)), 201);
  expect(initial.story_text).toMatchObject({ status: "pending", missing: [second], object_key: storyKey(id) });
  expect(await bucket().head(storyKey(id))).toBeNull();
  const complete = await write(await api(`${collection}/${second}`, jsonBody(secondPayload)), 201);
  expect(complete.story_text).toMatchObject({ status: "generated", missing: [], error: null, object_key: storyKey(id) });
  const expected = "title:\nหลังฝนยังมีพรุ่งนี้\n\nstory:\n\n  เรื่องเล่า — Straße\n\nใหม่ 🎵\n\n" +
    "🎬 หลังฝนยังมีพรุ่งนี้\nAfter the Rain, There Is Still Tomorrow\n\n" +
    `🎵 ${songTitle} — Mali\n\ntags:\n#เรื่องเล่า #Mali #ChornPlanetDrama\n`;
  const object = (await bucket().get(storyKey(id)))!;
  expect(object.httpMetadata).toMatchObject({ contentType: "text/plain; charset=utf-8", contentLanguage: "th" });
  expect(new Uint8Array(await object.arrayBuffer())).toEqual(new TextEncoder().encode(expected));
  expect(complete.story_text).toMatchObject({ etag: object.etag, size_bytes: object.size });
  for (const language of ["th", "en"] as const) {
    const json = await bucket().get(`${folder(id)}${language}.json`);
    expect(await json?.text()).toBe(`${JSON.stringify(content(id, language), null, 2)}\n`);
  }

  expect((await api(`${collection}/${second}`, jsonBody(secondPayload))).status).toBe(409);
  const repeated = await write(await api(`${collection}/${id}/${second}`, guarded("PUT", complete.meta.write_etag, secondPayload)), 200);
  expect(repeated.story_text?.etag).toBe(object.etag);
  expect(await (await bucket().get(storyKey(id)))?.text()).toBe(expected);
  expect((await bucket().list({ prefix: folder(id) })).objects.map(({ key }) => key))
    .toEqual(["en.json", "story.txt", "th.json"].map((name) => `${folder(id)}${name}`));
  expect(await (await api(`${collection}?drama_trailer_id=${id}`)).json()).toMatchObject({ pagination: { total: 2 } });
});

it("serializes simultaneous bilingual writes when the soundtrack already exists", async () => {
  const id = "story-concurrent-languages";
  expect((await createContentParent(id, await createSong("story-concurrent-song"))).status).toBe(201);
  const saved = await Promise.all((["th", "en"] as const).map(async (language) =>
    write(await api(`${collection}/${language}`, jsonBody(content(id, language))), 201)));
  expect(saved.map(({ story_text }) => story_text!.status).sort()).toEqual(["generated", "pending"]);
  expect(await (await bucket().get(storyKey(id)))?.text()).toContain("🎵 story-concurrent-song — Mali");
});

it("resyncs on concurrent content and trailer changes, soundtrack refresh, and lifecycle writes", async () => {
  const id = "story-lifecycle";
  const trailer = `/v1/drama/trailers/${id}`;
  const thai = `${collection}/${id}/th`;
  const getStory = async () => (await bucket().get(storyKey(id)))?.text();
  expect((await createContentParent(id)).status).toBe(201);
  const created = await Promise.all((["th", "en"] as const).map(async (language) =>
    write(await api(`${collection}/${language}`, jsonBody(content(id, language))), 201)));
  expect(created.map(({ story_text }) => story_text?.missing[0])).toEqual(expect.arrayContaining(["soundtrack"]));
  expect(await bucket().head(storyKey(id))).toBeNull();

  const songId = await createSong("story-new-song", "เพลงใหม่");
  const soundtrack = { song_id: songId, music_version: null, selection_reason: null, matching_lyrics: [] };
  expect((await api(trailer, guarded("PATCH", '"1"', { soundtrack, title_en: "Revised English Title" }))).status).toBe(200);
  expect(await getStory()).toContain("Revised English Title\n\n🎵 เพลงใหม่ — Mali");

  const updates = await Promise.all([
    api(thai, guarded("PATCH", created[0].meta.write_etag, { long_story: "ย่อหน้าใหม่\n\n“ก้าวต่อไป”" })),
    api(trailer, guarded("PATCH", '"2"', { title_th: "ชื่อเรื่องใหม่" })),
  ]);
  expect(updates.map(({ status }) => status)).toEqual([200, 200]);
  const updated = await write(updates[0], 200);
  expect(await getStory()).toContain("ย่อหน้าใหม่\n\n“ก้าวต่อไป”\n\n🎬 ชื่อเรื่องใหม่");
  expect((await api(`/v1/songs/${songId}`, guarded("PATCH", '"1"', { song_name: "เพลงที่แก้ไข" }))).status).toBe(200);
  const retried = await write(await api(thai, guarded("PUT", updated.meta.write_etag, updated.drama_content)), 200);
  expect(await getStory()).toContain("🎵 เพลงที่แก้ไข — Mali");

  const removed = await write(await api(thai, guarded("DELETE", retried.meta.write_etag)), 200);
  expect(removed.story_text).toMatchObject({ status: "pending", missing: ["th"] });
  expect(await bucket().head(storyKey(id))).toBeNull();
  const restored = await write(await api(`${thai}/restore`, guarded("POST", removed.meta.write_etag)), 200);
  expect(restored.story_text?.status).toBe("generated");
  expect((await api(trailer, guarded("DELETE", '"3"'))).status).toBe(200);
  expect(await bucket().head(storyKey(id))).toBeNull();
  expect(await bucket().head(`${folder(id)}th.json`)).not.toBeNull();
  expect((await api(`${trailer}/restore`, guarded("POST", '"4"'))).status).toBe(200);
  expect(await getStory()).toContain("🎵 เพลงที่แก้ไข — Mali");
});

it("keeps verified JSON if the story write fails and recovers through the existing PUT", async () => {
  const id = "story-r2-failure";
  expect((await createContentParent(id, await createSong("story-failure-song"))).status).toBe(201);
  await write(await api(`${collection}/th`, jsonBody(content(id, "th"))), 201);
  const storage = bucket();
  const failing = new Proxy(storage, {
    get(target, property, receiver) {
      if (property === "put") {
        const put: R2Bucket["put"] = async (key, value, options) => {
          if (key === storyKey(id)) throw new Error("Simulated R2 write failure");
          return target.put(key, value, options);
        };
        return put;
      }
      const member = Reflect.get(target, property, receiver);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  const en = content(id, "en");
  const saved = await createDramaContent({ DB: env.DB, DRAMA_CONTENT_BUCKET: failing }, en);
  expect(saved.story_text).toMatchObject({
    status: "failed", error: { code: "DRAMA_STORY_TEXT_SYNC_FAILED" }, object_key: storyKey(id),
  });
  expect(await (await storage.get(`${folder(id)}en.json`))?.json()).toEqual(en);
  expect(await storage.head(storyKey(id))).toBeNull();
  const recovered = await write(await api(`${collection}/${id}/en`, guarded("PUT", saved.meta.write_etag, en)), 200);
  expect(recovered.story_text?.status).toBe("generated");
  expect(await storage.head(storyKey(id))).not.toBeNull();
});
