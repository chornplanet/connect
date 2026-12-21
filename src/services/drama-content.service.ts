import { ApiError, zodErrorDetails } from "../lib/errors";
import { buildDramaMedia, dramaImageEntries, preserveGeneratedVariants, readDramaImageManifest } from "../lib/drama-media";
import { formatDramaStoryText, formatMusicTemplate } from "../lib/drama-story-text";
import { MAX_BODY_BYTES, nowIso } from "../lib/http";
import {
  dramaContentDerived, dramaContentIdentity, dramaContentInput, dramaContentLanguage, dramaContentStored, publicationTags,
  type DramaAssetWriteResult,
  type DramaContent, type DramaContentIdentity, type DramaContentPatch, type DramaContentQuery,
  type DramaStoryTextResult, type StoredDramaContent,
} from "../schemas/drama-content.schema";
import type { AppEnv } from "../types/env";
import { getDramaSoundtrack, saveDerivedDramaObject, saveDramaStoryText, verifyDramaStoryText } from "./drama-story.service";
import { dramaTrailerTaxonomyScope, type DramaTrailerDataPath } from "./drama-trailer.service";

type Store = Pick<AppEnv, "DB" | "DRAMA_CONTENT_BUCKET">;
type ParentPaths = { drama_trailer_id: string; data_path: DramaTrailerDataPath };
type ParentLifecycle = ParentPaths & { deleted_at: string | null };
type Parent = ParentLifecycle & {
  is_cdn_data: number;
  song_id: string | null;
  title_th: string;
  title_en: string;
  category: string;
  sub_category: string;
};
type ParentRow = Omit<Parent, "data_path"> & { data_path: string };
export type ContentChange =
  | { operation: "replace"; content: DramaContent }
  | { operation: "update"; patch: DramaContentPatch }
  | { operation: "delete" | "restore" };

const prefix = "drama/life-story-";
const contentType = "application/json; charset=utf-8";
const languages = dramaContentLanguage.options;
const duplicateMessage = "Content already exists for this trailer and language. Read it with include_deleted before retrying.";
const parentColumns = `t.drama_trailer_id, t.data_path, t.deleted_at, t.title_th, t.title_en,
  c.short AS category, s.sub_category, t.is_cdn_data, t.soundtrack_song_id AS song_id`;

function fromParentRow(row: ParentRow): Parent {
  return { ...row, data_path: JSON.parse(row.data_path) as DramaTrailerDataPath };
}

function bucket(env: Store): R2Bucket {
  if (!env.DRAMA_CONTENT_BUCKET) {
    throw new ApiError(503, "DRAMA_CONTENT_STORAGE_UNAVAILABLE", "Drama Contents storage is not configured.");
  }
  return env.DRAMA_CONTENT_BUCKET;
}

function invalidParent() {
  return new ApiError(400, "INVALID_DRAMA_TRAILER", "drama_trailer_id must reference an active Drama Trailer.");
}

function notFound() {
  return new ApiError(404, "NOT_FOUND", "Drama content not found.");
}

function integrityError() {
  return new ApiError(502, "DRAMA_CONTENT_VERIFICATION_FAILED", "Drama content could not be verified. Read the current record before retrying.");
}

async function getParent(env: Store, id: string) {
  const parent = await env.DB.prepare(`SELECT ${parentColumns} ${dramaTrailerTaxonomyScope} WHERE t.drama_trailer_id = ?`)
    .bind(id).first<ParentRow>();
  if (!parent) throw invalidParent();
  return fromParentRow(parent);
}

function objectKey(parent: ParentPaths, identity: DramaContentIdentity) {
  const { drama_trailer_id, language } = dramaContentIdentity.parse(identity);
  const path = parent.data_path[language];
  if (drama_trailer_id !== parent.drama_trailer_id || !/^\/drama\/life-story-\d+\/[^/]+\/[^/]+$/.test(path) ||
      !path.endsWith(`/${drama_trailer_id}/${language}.json`)) {
    throw integrityError();
  }
  return path.slice(1);
}

function siblingKey(parent: ParentPaths, kind: "story" | "image" | "video") {
  const thKey = objectKey(parent, { drama_trailer_id: parent.drama_trailer_id, language: "th" });
  const name = kind === "story" ? "story.txt" : `${kind}.json`;
  const key = `${thKey.slice(0, thKey.lastIndexOf("/") + 1)}${name}`;
  if (parent.data_path[kind] !== `/${key}`) throw integrityError();
  return key;
}

function writeTag(object: R2Object) {
  // R2 ETags can repeat for identical bytes, including delete and restore.
  return `"${object.etag}:${object.version}"`;
}

function conflict(object: R2Object | null) {
  return new ApiError(409, "ETAG_CONFLICT", "Content changed. Read and review it before retrying.", {
    current_etag: object?.etag ?? null,
    current_write_etag: object ? writeTag(object) : null,
  });
}

function deletedAt(object: R2Object) {
  return object.customMetadata?.deleted_at ?? null;
}

async function toRecord(object: R2ObjectBody, parent: ParentLifecycle, identity: DramaContentIdentity, expectedText?: string) {
  if (object.size > MAX_BODY_BYTES || object.key !== objectKey(parent, identity)) {
    await object.body.cancel();
    throw integrityError();
  }
  const text = await object.text();
  if (expectedText !== undefined && text !== expectedText) throw integrityError();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw integrityError();
  }
  const result = dramaContentStored.safeParse(raw);
  if (!result.success || result.data.drama_trailer_id !== identity.drama_trailer_id || result.data.language !== identity.language) {
    throw integrityError();
  }
  return {
    drama_content: result.data,
    meta: {
      object_key: object.key,
      etag: object.etag,
      write_etag: writeTag(object),
      size_bytes: object.size,
      uploaded_at: object.uploaded.toISOString(),
      deleted_at: deletedAt(object),
      parent_deleted_at: parent.deleted_at,
    },
    publication_tags: publicationTags(result.data),
  };
}

async function read(env: Store, parent: ParentLifecycle, identity: DramaContentIdentity, includeDeleted = false) {
  if (parent.deleted_at && !includeDeleted) return null;
  const object = await bucket(env).get(objectKey(parent, identity));
  if (!object) return null;
  if (deletedAt(object) && !includeDeleted) {
    await object.body.cancel();
    return null;
  }
  return toRecord(object, parent, identity);
}

type ContentRecord = Awaited<ReturnType<typeof toRecord>>;

function isEnriched(content: StoredDramaContent | undefined) {
  if (content?.title === undefined || content.music_template === undefined) return false;
  const { cast, soundtrack, category, sub_category } = content;
  return dramaContentDerived.safeParse({ cast, soundtrack, category, sub_category }).success;
}

// The coordinator holds the per-trailer queue through this entire operation.
export async function syncDramaStoryText(
  env: Store, parent: ParentLifecycle, saved?: ContentRecord,
): Promise<DramaStoryTextResult> {
  const result: Omit<DramaStoryTextResult, "status"> = {
    object_key: null, missing: [], error: null, etag: null, size_bytes: null,
  };
  const { drama_trailer_id, deleted_at } = parent;
  try {
    const identity = { drama_trailer_id, language: "th" } as const;
    const key = siblingKey(parent, "story");
    const storage = bucket(env);
    result.object_key = key;

    const th = !deleted_at && (saved ?? await read(env, parent, identity));
    if (th && !th.meta.deleted_at) {
      const { title, music_template } = th.drama_content;
      if (title === undefined || music_template === undefined) {
        return { ...result, status: "migration_required" };
      }
      const text = formatDramaStoryText({ ...th.drama_content, title, music_template });
      return { ...result, ...await saveDramaStoryText(storage, key, text) };
    }

    result.missing.push(deleted_at ? "trailer" : "th");
    if (await storage.head(key)) await storage.delete(key);
    return { ...result, status: "pending" };
  } catch (error) {
    console.error("Drama story.txt synchronization failed.", {
      drama_trailer_id, object_key: result.object_key, error: error instanceof Error ? error.message : "Unknown error",
    });
    return {
      ...result, status: "failed",
      error: { code: "DRAMA_STORY_TEXT_SYNC_FAILED", message: "story.txt could not be synchronized. Review storage before retrying." },
    };
  }
}

export async function getDramaContent(env: Store, identity: DramaContentIdentity, includeDeleted = false) {
  const record = await read(env, await getParent(env, identity.drama_trailer_id), identity, includeDeleted);
  if (!record) throw notFound();
  return record;
}

export async function getBilingualDramaContent(env: Store, id: string) {
  const parent = await getParent(env, id);
  if (parent.deleted_at) throw invalidParent();
  const storage = bucket(env);
  async function asset(kind: "image" | "video") {
    const object_key = siblingKey(parent, kind);
    const object = await storage.head(object_key);
    return {
      object_key, exists: !!object && !deletedAt(object), etag: object?.etag ?? null,
      size_bytes: object?.size ?? null, uploaded_at: object?.uploaded.toISOString() ?? null,
    };
  }
  const [th, en, image, video, story] = await Promise.all([
    read(env, parent, { drama_trailer_id: id, language: "th" }),
    read(env, parent, { drama_trailer_id: id, language: "en" }),
    asset("image"), asset("video"), parent.is_cdn_data ? storage.head(siblingKey(parent, "story")) : null,
  ]);
  return {
    drama_trailer_id: id, complete: !!th && !!en, availability: { th: !!th, en: !!en }, documents: { th, en },
    is_cdn_data: !!(parent.is_cdn_data && th && en && story && !deletedAt(story) && image.exists && video.exists),
    assets: { image, video },
  };
}

export async function checkDuplicateDramaContent(env: Store, identity: DramaContentIdentity) {
  const parent = await getParent(env, identity.drama_trailer_id);
  const duplicate = !!await bucket(env).head(objectKey(parent, identity));
  return { ...identity, duplicate, ...(duplicate && {
    conflict: { code: "DUPLICATE_DRAMA_CONTENT" as const, message: duplicateMessage },
  }) };
}

export async function hasDramaContent(env: Store, parent: ParentPaths) {
  const { drama_trailer_id } = parent;
  const objects = await Promise.all(languages.map((language) => bucket(env).head(objectKey(parent, { drama_trailer_id, language }))));
  return objects.some(Boolean);
}

function artistTag(value: string | null) {
  return value && `#${value.replace(/[\s\p{White_Space}#]+/gu, "")}`.normalize("NFC").toLowerCase();
}

async function validateContent(env: Store, parent: Parent, content: unknown) {
  const result = dramaContentInput.safeParse(content);
  if (!result.success) {
    throw new ApiError(400, "VALIDATION_ERROR", "Drama content validation failed.", zodErrorDetails(result.error));
  }
  const soundtrack = parent.song_id ? await getDramaSoundtrack(env.DB, parent.song_id) : null;
  if (parent.song_id) {
    if (!soundtrack || result.data.music_template !== formatMusicTemplate(
      parent.title_th, parent.title_en, soundtrack.songTitle, soundtrack.artist,
    )) {
      throw new ApiError(400, "VALIDATION_ERROR", "Drama content validation failed.", [{
        path: "music_template", code: "custom", message: "Use the registered Thai and English titles and the active catalog song and artist credit.",
      }]);
    }
    const aliases = new Set(soundtrack.nicknames.map(artistTag));
    if (!result.data.tags.some((tag) => aliases.has(artistTag(tag)))) {
      throw new ApiError(400, "MISSING_SOUNDTRACK_ARTIST_TAG", "Include a soundtrack artist nickname hashtag in tags.");
    }
  }
  const { data } = result;
  const names = await env.DB.prepare(`SELECT
    CASE WHEN ? = 'th' THEN p.th_info ELSE p.en_info END AS info
    FROM drama_trailer_people cp JOIN population p ON p.people_id = cp.people_id
    WHERE cp.drama_trailer_id = ? ORDER BY cp.position`)
    .bind(data.language, parent.drama_trailer_id).all<{ info: string }>();
  const cast = names.results.map(({ info }) => {
    const { nickname, firstname } = JSON.parse(info);
    if (typeof nickname !== "string" || !nickname.trim() || typeof firstname !== "string" || !firstname.trim()) {
      throw integrityError();
    }
    return `${nickname.trim()} ${firstname.trim()}`;
  }).join(data.language === "th" ? " และ " : " and ");
  const derived = dramaContentDerived.parse({
    cast, soundtrack: soundtrack && `${soundtrack.songTitle} — ${soundtrack.artist}`,
    category: parent.category, sub_category: parent.sub_category,
  });
  const { drama_trailer_id, language, title, ...editable } = data;
  return { drama_trailer_id, language, title, ...derived, ...editable };
}

function serialize(content: object) {
  const text = `${JSON.stringify(content, null, 2)}\n`;
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Serialized Drama Contents JSON is too large.");
  }
  return text;
}

async function persist(env: Store, parent: Parent, content: StoredDramaContent, deleted: string | null, previous?: R2Object) {
  const storage = bucket(env);
  const identity = { drama_trailer_id: content.drama_trailer_id, language: content.language };
  const key = objectKey(parent, identity);
  const text = serialize(content);
  const saved = await storage.put(key, text, {
    onlyIf: previous ? { etagMatches: previous.etag } : new Headers({ "If-None-Match": "*" }),
    httpMetadata: { contentType },
    customMetadata: deleted ? { deleted_at: deleted } : {},
  });
  if (!saved) {
    if (previous) throw conflict(await storage.head(key));
    throw new ApiError(409, "DUPLICATE_DRAMA_CONTENT", duplicateMessage);
  }
  const verified = await storage.get(key);
  if (!verified) throw integrityError();
  if (verified.version !== saved.version || verified.etag !== saved.etag || verified.size !== saved.size
      || verified.httpMetadata?.contentType !== contentType || deletedAt(verified) !== deleted) {
    await verified.body.cancel();
    throw integrityError();
  }
  return toRecord(verified, parent, identity, text);
}

async function prepareCreate(env: Store, content: DramaContent) {
  const parent = await getParent(env, content.drama_trailer_id);
  if (parent.deleted_at) throw invalidParent();
  return { parent, content: await validateContent(env, parent, content) };
}

export async function validateDramaContentDraft(env: Store, draft: DramaContent) {
  bucket(env);
  const { parent, content } = await prepareCreate(env, draft);
  const { drama_trailer_id, language } = content;
  serialize(content);
  return { drama_trailer_id, language, object_key: objectKey(parent, { drama_trailer_id, language }), valid: true };
}

// Called only from the per-trailer coordinator.
export async function createDramaContent(env: Store, draft: DramaContent) {
  const { parent, content } = await prepareCreate(env, draft);
  const saved = await persist(env, parent, content, null);
  return afterContentWrite(env, parent, saved);
}

async function setCdnData(env: Store, id: string, ready: boolean) {
  await env.DB.prepare("UPDATE drama_trailers SET is_cdn_data = ? WHERE drama_trailer_id = ? AND is_cdn_data <> ?")
    .bind(Number(ready), id, Number(ready)).run();
}

async function syncCdnData(env: Store, parent: ParentLifecycle, story?: DramaStoryTextResult, saved?: ContentRecord) {
  if (parent.deleted_at || saved?.meta.deleted_at) return { is_cdn_data: false };
  const id = parent.drama_trailer_id;
  const storage = bucket(env);
  const imageKey = siblingKey(parent, "image");
  const media = buildDramaMedia(id, imageKey.slice(0, imageKey.lastIndexOf("/")));
  async function save(kind: "image" | "video"): Promise<DramaAssetWriteResult> {
    const object_key = siblingKey(parent, kind);
    try {
      let sameBasePaths = false;
      if (kind === "image") {
        const current = await storage.get(object_key);
        const previous = current && await readDramaImageManifest(current, id);
        preserveGeneratedVariants(media.image, previous?.manifest);
        if (previous) {
          const sources = [...dramaImageEntries(previous.manifest)].map(({ image }) => image.src);
          sameBasePaths = [...dramaImageEntries(media.image)].every(({ image }, index) => image.src === sources[index]);
        }
      }
      const saved = await saveDerivedDramaObject(storage, object_key, serialize(media[kind]), { contentType }, async () => {
        if (kind === "image") {
          await env.DB.prepare(`UPDATE drama_trailers
            SET is_asset_image = 0, is_published = 0, is_base_png = CASE WHEN ? THEN is_base_png ELSE 0 END
            WHERE drama_trailer_id = ? AND (is_asset_image = 1 OR is_published = 1 OR (is_base_png = 1 AND NOT ?))`)
            .bind(Number(sameBasePaths), id, Number(sameBasePaths)).run();
        } else {
          await env.DB.prepare(`UPDATE drama_trailers SET is_asset_video = 0, is_published = 0
            WHERE drama_trailer_id = ? AND (is_asset_video = 1 OR is_published = 1)`)
            .bind(id).run();
        }
      });
      return { ...saved, object_key, error: null };
    } catch (error) {
      console.error("Drama media synchronization failed", { object_key, error: String(error) });
      return {
        status: "failed", object_key, etag: null, size_bytes: null,
        error: { code: "DRAMA_MEDIA_SYNC_FAILED", message: "Media metadata could not be synchronized. Retry with the current write ETag." },
      };
    }
  }

  const [image, video] = await Promise.all([save("image"), save("video")]);
  let is_cdn_data = false;
  if (image.status !== "failed" && video.status !== "failed") {
    try {
      const [th, en] = await Promise.all(languages.map((language) => saved?.drama_content.language === language
        ? saved : read(env, parent, { drama_trailer_id: id, language })));
      const thai = th?.drama_content;
      if (thai?.title !== undefined && thai.music_template !== undefined && isEnriched(thai) && isEnriched(en?.drama_content)) {
        is_cdn_data = story ? story.status === "generated" || story.status === "not_modified"
          : await verifyDramaStoryText(storage, siblingKey(parent, "story"),
            formatDramaStoryText({ ...thai, title: thai.title, music_template: thai.music_template }));
      }
    } catch (error) {
      console.error("Drama readiness verification failed", { drama_trailer_id: id, error: String(error) });
    }
  }
  if (is_cdn_data) await setCdnData(env, id, true);
  return { assets: { image, video }, is_cdn_data };
}

async function afterContentWrite(env: Store, parent: Parent, saved: ContentRecord) {
  const story_text = saved.drama_content.language === "th" ? await syncDramaStoryText(env, parent, saved) : undefined;
  const readiness = await syncCdnData(env, parent, story_text, saved);
  if (!readiness.is_cdn_data) {
    await env.DB.prepare(`UPDATE drama_trailers SET is_cdn_data = 0, is_published = 0
      WHERE drama_trailer_id = ? AND (is_cdn_data = 1 OR is_published = 1)`).bind(parent.drama_trailer_id).run();
  }
  return { ...saved, ...(story_text && { story_text }), ...readiness };
}

export async function syncDramaTrailerContentLifecycle(env: Store, parent: ParentLifecycle) {
  const story = await syncDramaStoryText(env, parent);
  if (parent.deleted_at || story.status === "pending") return false;
  return (await syncCdnData(env, parent, story)).is_cdn_data;
}

export async function changeDramaContent(env: Store, identity: DramaContentIdentity, expected: string, change: ContentChange) {
  const parent = await getParent(env, identity.drama_trailer_id);
  if (parent.deleted_at && change.operation !== "delete") throw invalidParent();
  const key = objectKey(parent, identity);
  const current = await bucket(env).get(key);
  if (!current) throw notFound();
  const record = await toRecord(current, parent, identity);
  if (writeTag(current) !== expected) throw conflict(current);
  const { operation } = change;
  if (operation === "restore" && !deletedAt(current)) {
    throw new ApiError(409, "DRAMA_CONTENT_NOT_DELETED", "Drama content is already active.");
  }
  if (operation !== "restore" && deletedAt(current)) throw notFound();

  const { cast: _cast, soundtrack: _soundtrack, category: _category, sub_category: _subCategory, ...editable } = record.drama_content;
  const previous = record.drama_content;
  const next = operation === "replace" ? change.content : operation === "update" ? { ...editable, ...change.patch } : previous;
  if (next.drama_trailer_id !== identity.drama_trailer_id || next.language !== identity.language) {
    throw new ApiError(400, "DRAMA_CONTENT_IDENTITY_MISMATCH", "The document identity must match the requested identity.");
  }
  if (operation === "update" && (next.title === undefined || next.music_template === undefined)) {
    throw new ApiError(409, "DRAMA_CONTENT_MIGRATION_REQUIRED", "Upgrade legacy content with a canonical PUT or a patch supplying title and music_template.");
  }
  const content = operation === "delete" || operation === "restore" ? previous : await validateContent(env, parent, next);
  if (parent.is_cdn_data) await setCdnData(env, identity.drama_trailer_id, false);
  const saved = await persist(env, parent, content,
    operation === "delete" ? nowIso() : null, current);
  return afterContentWrite(env, parent, saved);
}

type Listed = { parent: Parent; identity: DramaContentIdentity; object: R2Object };

async function inventory(env: Store, id?: string) {
  const storage = bucket(env);
  const parents = id ? [await getParent(env, id)] :
    (await env.DB.prepare(`SELECT ${parentColumns} ${dramaTrailerTaxonomyScope} LIMIT 10001`).all<ParentRow>()).results.map(fromParentRow);
  if (parents.length > 10000) throw inventoryLimit();
  const byKey = new Map(parents.flatMap((parent) => languages.map((language) => {
    const identity = { drama_trailer_id: parent.drama_trailer_id, language };
    return [objectKey(parent, identity), { parent, identity }] as const;
  })));
  const documents: Listed[] = [];
  let cursor: string | undefined;
  const thaiKey = id ? objectKey(parents[0], { drama_trailer_id: id, language: "th" }) : null;
  const scope = thaiKey ? thaiKey.slice(0, thaiKey.lastIndexOf("/") + 1) : prefix;
  for (let page = 0; page < 30; page += 1) {
    const result: R2Objects = await storage.list({ prefix: scope, cursor, include: ["customMetadata"] });
    for (const object of result.objects) {
      const match = byKey.get(object.key);
      if (match) documents.push({ ...match, object });
    }
    if (!result.truncated) return { parents, documents };
    cursor = result.cursor;
  }
  throw inventoryLimit();
}

function inventoryLimit() {
  return new ApiError(503, "DRAMA_CONTENT_INVENTORY_LIMIT", "The inventory exceeds the request limit. Filter by trailer where supported.");
}

export async function listDramaContents(env: Store, query: DramaContentQuery) {
  const { documents } = await inventory(env, query.drama_trailer_id);
  const { language, include_deleted, page, limit, sort, order } = query;
  const rows = documents.filter(({ identity, object, parent }) =>
    (!language || identity.language === language) && (include_deleted || (!deletedAt(object) && !parent.deleted_at)));
  const value = (row: Listed) => sort === "uploaded_at" ? row.object.uploaded.toISOString() : row.identity[sort];
  const direction = order === "desc" ? -1 : 1;
  rows.sort((left, right) => direction * (value(left).localeCompare(value(right)) || left.object.key.localeCompare(right.object.key)));
  const requested = rows.slice((page - 1) * limit, page * limit);
  if (requested.reduce((bytes, { object }) => bytes + object.size, 0) > 5 * 1024 * 1024) {
    throw new ApiError(413, "RESULT_TOO_LARGE", "Use a smaller page limit.");
  }
  const data = await Promise.all(requested
    .map(({ parent, identity }) => read(env, parent, identity, include_deleted)));
  return { data: data.filter((item) => item !== null), pagination: { page, limit, total: rows.length, total_pages: Math.ceil(rows.length / limit) } };
}

export async function getDramaContentStatistics(env: Store) {
  const { parents, documents } = await inventory(env);
  const active = documents.filter(({ parent, object }) => !parent.deleted_at && !deletedAt(object));
  const deleted = documents.filter(({ object }) => deletedAt(object)).length;
  const th = new Set(active.filter(({ identity }) => identity.language === "th").map(({ identity }) => identity.drama_trailer_id));
  const en = new Set(active.filter(({ identity }) => identity.language === "en").map(({ identity }) => identity.drama_trailer_id));
  const withContent = new Set([...th, ...en]).size;
  return {
    total: documents.length, active: active.length, deleted, hidden_by_deleted_parent: documents.length - active.length - deleted,
    by_language: languages.map((language) => ({ language, count: (language === "th" ? th : en).size })),
    coverage: {
      trailers_with_content: withContent,
      trailers_with_thai_content: th.size,
      trailers_with_english_content: en.size,
      trailers_with_both_languages: th.size + en.size - withContent,
      active_trailers_without_content: parents.filter((parent) => !parent.deleted_at).length - withContent,
    },
  };
}
