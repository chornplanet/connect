import { expect, it } from "vitest";
import { registerDramaContents } from "../scripts/register-drama-content.mjs";
import { contentPayload } from "./drama-content-helpers";

it("preflights both documents, preserves a verified success, and retries only the missing language", async () => {
  const id = "registration-parent";
  const th = contentPayload(id);
  const en = contentPayload(id, "en");
  const records = new Map();
  const events = [];
  const messages = [];
  let failEnglish = true;
  const request = async (path, expected, input) => {
    if (path.includes("/trailers/")) return { drama_trailer: { drama_trailer_id: id, year: 2026 }, meta: { deleted_at: null } };
    if (path.endsWith("/check-duplicate")) return { drama_trailer_id: id, language: input.language, duplicate: records.has(input.language) };
    if (path.endsWith(`/${id}`)) {
      return { complete: records.size === 2, availability: { th: records.has("th"), en: records.has("en") }, documents: Object.fromEntries(records) };
    }
    const language = input?.language ?? path.split("/").at(-1).split("?")[0];
    const object_key = `drama/life-story-2569/${id}/${language}.json`;
    if (path.endsWith("validate_only=true")) {
      events.push(`validate ${language}`);
      return { object_key, valid: true };
    }
    if (expected === 201) {
      events.push(`create ${language}`);
      if (language === "en" && failEnglish) throw new Error("English write failed");
      expect(records.has(language)).toBe(false);
      const record = { drama_content: input, meta: { object_key, etag: language, deleted_at: null, parent_deleted_at: null } };
      records.set(language, record);
      return {
        ...record,
        story_text: { status: records.size === 2 ? "generated" : "pending" },
      };
    }
    return records.get(language);
  };
  const report = (message) => messages.push(message);
  await expect(registerDramaContents(th, en, request, report)).rejects.toThrow("English write failed");
  expect(events).toEqual(["validate th", "validate en", "create th", "create en"]);
  expect(messages).toEqual(["story.txt: pending", expect.stringMatching(/^th: created and verified/), expect.stringMatching(/^en: failed/)]);
  expect([...records.keys()]).toEqual(["th"]);
  failEnglish = false;
  events.length = 0;
  await registerDramaContents(th, en, request, report);
  expect(events).toEqual(["validate th", "validate en", "create en"]);
  expect(messages).toContain("story.txt: generated");
  expect(messages).toContain("Bilingual content is complete.");
});
