import { isDeepStrictEqual, parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const collection = "/v1/drama/contents";

export function editableDramaContent({ cast, soundtrack, category, sub_category, ...editable }) {
  return editable;
}

function stripVerifiedFooter(narrative, footers) {
  // Only remove a complete, matched suffix separated from the narrative by a blank line.
  const separator = /\r\n|\r|\n/g;
  const trailingFooter = /(?:\r\n|\r|\n)[ \t]*(?:\r\n|\r|\n)🎬 [^\r\n]+(?:\r\n|\r|\n)[^\r\n]+(?:\r\n|\r|\n)[ \t]*(?:\r\n|\r|\n)🎵 [^\r\n]+$/u;
  const match = trailingFooter.exec(narrative.trimEnd());
  if (!match) return { narrative, removed: null };
  const footer = match[0].trim().replace(separator, "\n");
  if (!footers.includes(footer)) throw new Error("Unrecognized trailing publication block; review manually.");
  const body = narrative.slice(0, match.index);
  if (!body.trim()) throw new Error("Removing the footer would leave no narrative.");
  return { narrative: body, removed: footer };
}

export async function migrateDramaContent(id, request, { apply = false, report = console.log } = {}) {
  const results = [];
  const record = (entry) => {
    results.push(entry);
    report({ drama_trailer_id: id, ...entry });
  };
  let ready;
  for (const language of ["th", "en"]) {
    const path = `${collection}/${id}/${language}`;
    let entry = { language };
    try {
      const stored = await request(`${path}?include_deleted=true`);
      if (stored.meta.deleted_at !== null || stored.meta.parent_deleted_at !== null) {
        record({ ...entry, status: "skipped", reason: "Content or trailer is deleted." });
        continue;
      }
      const content = editableDramaContent(stored.drama_content);
      if (content.drama_trailer_id !== id || content.language !== language) {
        throw new Error("Stored identity does not match the requested document.");
      }
      const canonical = content.title !== undefined && content.music_template !== undefined;
      ready ??= (await request(`${collection}/${id}`)).is_cdn_data;
      if (canonical && ready && ["cast", "soundtrack", "category", "sub_category"].every((key) => Object.hasOwn(stored.drama_content, key))) {
        record({ ...entry, status: "already_current" });
        continue;
      }
      const { next, details } = canonical ? { next: content, details: {} } : await canonicalize(id, language, content, request);
      entry = { ...entry, ...details };
      entry = { ...entry, object_key: stored.meta.object_key, write_etag: stored.meta.write_etag };
      const draft = await request(`${collection}/${language}?validate_only=true`, { method: "POST", body: next });
      if (!draft.valid || draft.object_key !== stored.meta.object_key) throw new Error("Draft validation did not confirm the existing key.");
      if (!apply) {
        record({ ...entry, status: "ready" });
        continue;
      }
      if (!stored.meta.write_etag) throw new Error("Missing write ETag.");
      const saved = await request(path, { method: "PUT", body: next, etag: stored.meta.write_etag });
      const verified = await request(path);
      if (!isDeepStrictEqual(editableDramaContent(verified.drama_content), next) ||
          !["cast", "soundtrack", "category", "sub_category"].every((key) => Object.hasOwn(verified.drama_content, key)) ||
          verified.meta.write_etag !== saved.meta.write_etag || verified.meta.object_key !== stored.meta.object_key) {
        throw new Error("Write read-back differs; review the current record.");
      }
      if (language === "th" && !["generated", "not_modified"].includes(saved.story_text?.status)) {
        record({ ...entry, status: "failed", reason: "JSON was migrated and verified; review story.txt synchronization.", story_text: saved.story_text });
        continue;
      }
      if (["image", "video"].some((kind) => !["generated", "not_modified"].includes(saved.assets?.[kind]?.status))) {
        record({ ...entry, status: "failed", reason: "JSON was migrated and verified; review media metadata synchronization.", assets: saved.assets });
        continue;
      }
      record({ ...entry, status: "migrated", story_text: saved.story_text, assets: saved.assets });
    } catch (error) {
      const status = error.status === 409 ? "conflict"
        : error.status === 404 || error.status === 400 || !apply ? "skipped" : "failed";
      record({ ...entry, status, reason: error.message });
    }
  }
  if (apply && results.every(({ status }) => ["already_current", "migrated"].includes(status))) {
    const verified = await request(`${collection}/${id}`);
    if (!verified.is_cdn_data || !verified.assets?.image?.exists || !verified.assets?.video?.exists) {
      record({ status: "failed", reason: "The bilingual read did not verify the complete CDN data set." });
    }
  }
  return results;
}

async function canonicalize(id, language, content, request) {
  const { drama_trailer: trailer } = await request(`/v1/drama/trailers/${id}`);
  const songId = trailer.soundtrack.song_id;
  if (!songId) throw new Error("No registered soundtrack; review manually.");
  const { song } = await request(`/v1/songs/${encodeURIComponent(songId)}`);
  const { person } = await request(`/v1/people/${encodeURIComponent(song.people_id)}`);
  const artist = person.en_info.nickname?.trim() || person.th_info.nickname?.trim();
  const { title_th, title_en } = trailer;
  const songName = song.song_name?.trim();
  if (![title_th, title_en, songName, artist].every((value) => value?.trim() && !/[\r\n]/u.test(value))) {
    throw new Error("Missing or multiline title, song name, or artist credit; review manually.");
  }
  const credit = `🎵 ${songName} — ${artist}`;
  const music_template = `🎬 ${title_th}\n${title_en}\n\n${credit}`;
  const title = language === "th" ? title_th : title_en;
  const englishFirst = `🎬 ${title_en}\n${title_th}\n\n`;
  const footers = [music_template, `${englishFirst}${credit}`];
  // This translated credit was verified on the audited legacy English object.
  if (id === "the-day-no-one-sees-us" && language === "en" && songId === "tham-yang-wai-pai-tor" && artist === "THAM") {
    footers.push(`${englishFirst}🎵 Still Going... Moving Forward — THAM`);
  }
  const long = stripVerifiedFooter(content.long_story, footers);
  const short = stripVerifiedFooter(content.short_story, footers);
  return {
    next: { ...content, title, music_template, long_story: long.narrative, short_story: short.narrative },
    details: {
      title_source: "/v1/drama/trailers", song_id: songId, people_id: song.people_id,
      title, music_template, removed_footers: { long_story: long.removed, short_story: short.removed },
      narratives: {
        long_story: { before: content.long_story.length, after: long.narrative.length },
        short_story: { before: content.short_story.length, after: short.narrative.length },
      },
    },
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    trailer: { type: "string", multiple: true },
    origin: { type: "string", default: "http://127.0.0.1:8787" },
    apply: { type: "boolean" },
  } });
  const token = process.env.API_TOKEN;
  if (!token || !values.trailer?.length || values.trailer.some((id) => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id))) {
    throw new Error("Set API_TOKEN and supply one or more explicit --trailer IDs. Use --apply to write.");
  }
  const origin = new URL(values.origin);
  const local = origin.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname);
  if ((!local && origin.origin !== "https://connect.chornplanet.com") || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash) throw new Error("Use the production Connect HTTPS origin or local HTTP loopback.");
  const request = async (path, { method = "GET", body, etag } = {}) => {
    const headers = { Authorization: `Bearer ${token}` };
    if (body) headers["Content-Type"] = "application/json";
    if (etag) headers["If-Match"] = etag;
    const response = await fetch(new URL(path, origin), {
      method, headers, body: body && JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.data) {
      throw Object.assign(new Error(`${method} ${path}: HTTP ${response.status} ${payload?.error?.code ?? ""}`.trim()), { status: response.status });
    }
    return payload.data;
  };
  for (const id of new Set(values.trailer)) {
    const results = await migrateDramaContent(id, request, { apply: values.apply, report: (row) => console.log(JSON.stringify(row)) });
    if (results.some(({ status }) => !["ready", "migrated", "already_current"].includes(status))) process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
