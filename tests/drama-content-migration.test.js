import { expect, it } from "vitest";
import { migrateDramaContent } from "../scripts/migrate-drama-content.mjs";
import { contentPayload } from "./drama-content-helpers";

const id = "the-day-no-one-sees-us";

function setup() {
  const stored = {};
  for (const language of ["th", "en"]) {
    const { title, music_template, ...old } = contentPayload(id, language);
    const [th, en] = music_template.split("\n");
    const footer = language === "th" ? music_template : `🎬 ${en}\n${th.slice(3).trimStart()}\n\n🎵 Still Going... Moving Forward — THAM`;
    stored[language] = {
      drama_content: { ...old, long_story: `รักษาข้อความ\r\n\r\n“ diálogo ”\r\n\r\n${footer}`, short_story: `สั้น\n\n${footer}` },
      meta: { deleted_at: null, parent_deleted_at: null, object_key: `drama/life-story-2569/${id}/${language}.json`, write_etag: '"old"' },
    };
  }
  const writes = [];
  const request = async (path, { method = "GET", body, etag } = {}) => {
    if (path === `/v1/drama/contents/${id}`) return {
      is_cdn_data: ["th", "en"].every((language) => !!stored[language].drama_content.cast),
      assets: { image: { exists: true }, video: { exists: true } },
    };
    if (path.startsWith("/v1/drama/trailers/")) return { drama_trailer: {
      title_th: contentPayload(id, "th").title, title_en: contentPayload(id, "en").title,
      soundtrack: { song_id: "tham-yang-wai-pai-tor" },
    } };
    if (path.startsWith("/v1/songs/")) return { song: { song_name: "ยังไหว...ไปต่อ", people_id: "tham-tham" } };
    if (path.startsWith("/v1/people/")) return { person: { en_info: { nickname: "THAM" } } };
    const language = path.split("?")[0].split("/").at(-1);
    if (method === "POST") return { valid: true, object_key: stored[language].meta.object_key };
    if (method === "PUT") {
      writes.push(language);
      if (etag !== stored[language].meta.write_etag) throw Object.assign(new Error("ETag conflict"), { status: 409 });
      const derived = { cast: "Test Cast", soundtrack: "ยังไหว...ไปต่อ — THAM", category: "Drama", sub_category: "Career" };
      stored[language] = { drama_content: { ...body, ...derived }, meta: { ...stored[language].meta, write_etag: '"new"' } };
      return {
        ...stored[language], ...(language === "th" && { story_text: { status: "generated" } }),
        assets: { image: { status: "generated" }, video: { status: "generated" } },
      };
    }
    return structuredClone(stored[language]);
  };
  stored.th.drama_content.long_story = stored.th.drama_content.long_story.replace(" — Mali", " — THAM");
  stored.th.drama_content.short_story = stored.th.drama_content.short_story.replace(" — Mali", " — THAM");
  return { stored, writes, request };
}

it("dry-runs then migrates exact legacy footers with an ETag and preserves narrative and fields", async () => {
  const { stored, writes, request } = setup();
  const original = structuredClone(stored);
  const report = () => {};
  const dryRun = await migrateDramaContent(id, request, { report });
  expect(dryRun.map(({ status }) => status)).toEqual(["ready", "ready"]);
  expect(dryRun[1].removed_footers.long_story).toContain("Still Going... Moving Forward — THAM");
  expect(stored).toEqual(original);
  expect(writes).toEqual([]);
  const applied = await migrateDramaContent(id, request, { apply: true, report });
  expect(applied.map(({ status }) => status)).toEqual(["migrated", "migrated"]);
  expect(writes).toEqual(["th", "en"]);
  for (const language of writes) {
    expect(stored[language].drama_content).toMatchObject({
      ...original[language].drama_content, long_story: "รักษาข้อความ\r\n\r\n“ diálogo ”", short_story: "สั้น",
      title: contentPayload(id, language).title, music_template: dryRun[0].music_template,
    });
  }
  expect((await migrateDramaContent(id, request, { report })).map(({ status }) => status)).toEqual(["already_current", "already_current"]);
});

it("enriches canonical documents without changing their editable fields", async () => {
  const { stored, writes, request } = setup();
  for (const language of ["th", "en"]) stored[language].drama_content = contentPayload(id, language);
  const original = structuredClone(stored);
  expect((await migrateDramaContent(id, request, { apply: true, report: () => {} })).map(({ status }) => status))
    .toEqual(["migrated", "migrated"]);
  expect(writes).toEqual(["th", "en"]);
  for (const language of writes) {
    expect(stored[language].drama_content).toMatchObject({ ...original[language].drama_content, cast: "Test Cast" });
  }
});

it("reports ETag conflicts and leaves ambiguous narrative suffixes untouched", async () => {
  const { stored, writes, request } = setup();
  stored.en.drama_content.short_story = "Narrative\n\n🎬 Unknown\nUnrecognized\n\n🎵 Another Song — THAM";
  const original = structuredClone(stored);
  const race = (path, options) => {
    if (options?.method === "PUT") return request(path, { ...options, etag: '"stale"' });
    return request(path, options);
  };
  const results = await migrateDramaContent(id, race, { apply: true, report: () => {} });
  expect(results.map(({ status }) => status)).toEqual(["conflict", "failed"]);
  expect(writes).toEqual(["th"]);
  expect(stored).toEqual(original);
});
