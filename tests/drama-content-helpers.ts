import afterTheRain from "./fixtures/after-the-rain.json";
import peopleSeed from "./fixtures/people.seed.json";
import { api, jsonBody } from "./helpers";

export function createContentParent(drama_trailer_id: string, song_id: string | null = null) {
  const { id: _id, ...trailer } = afterTheRain;
  return api("/v1/drama/trailers", jsonBody({
    ...trailer,
    drama_trailer_id,
    people_id: [peopleSeed.find((person) => person.is_drama)!.people_id],
    soundtrack: { song_id, music_version: null, selection_reason: null, matching_lyrics: [] },
  }));
}

export function contentPayload(drama_trailer_id: string, language: "th" | "en" = "th", songTitle = "ยังไหว...ไปต่อ") {
  const { title_th, title_en } = afterTheRain;
  return {
    drama_trailer_id, language,
    title: language === "th" ? title_th : title_en,
    quote: language === "th" ? "“ความหวัง” ❤️" : "“Hope” ❤️",
    long_story: "  เรื่องเล่า — Straße\r\n\r\nใหม่ 🎵\n",
    short_story: "Cafe\u0301 ✨",
    music_template: `🎬 ${title_th}\n${title_en}\n\n🎵 ${songTitle} — Mali`,
    pinned_comment: "What would you do? 🤍 <b> plain text </b>",
    tags: ["#เรื่องเล่า", "#Artist", "#เรื่องเล่า"],
    tags_short: ["#ใหม่", "#Artist", "#Drama", "#Shorts"],
    tags_mandatory: ["#ChornPlanetDrama", "#Artist"],
  };
}

export function enrichedPayload(input: ReturnType<typeof contentPayload>, soundtrack: string | null = null) {
  const { drama_trailer_id, language, title, ...editable } = input;
  return {
    drama_trailer_id, language, title,
    cast: language === "th" ? "นิรันดร์ ธารทดสอบ" : "Niran Teststream",
    soundtrack, category: afterTheRain.category, sub_category: afterTheRain.sub_category,
    ...editable,
  };
}
