import { ApiError, zodErrorDetails } from "../lib/errors";
import { formatDramaStoryText, formatMusicTemplate } from "../lib/drama-story-text";
import { MAX_BODY_BYTES, nowIso } from "../lib/http";
import {
  dramaContentIdentity, dramaContentInput, dramaContentLanguage, dramaContentStored, publicationTags,
  type DramaContent, type DramaContentIdentity, type DramaContentPatch, type DramaContentQuery,
  type DramaStoryTextResult, type StoredDramaContent,
} from "../schemas/drama-content.schema";
import type { AppEnv } from "../types/env";
import { getDramaSoundtrack, saveDramaStoryText } from "./drama-story.service";
import type { DramaTrailerDataPath } from "./drama-trailer.service";

type Store = Pick<AppEnv, "DB" | "DRAMA_CONTENT_BUCKET">;
type ParentPaths = { drama_trailer_id: string; data_path: DramaTrailerDataPath };
type ParentLifecycle = ParentPaths & { deleted_at: string | null };
type Parent = ParentLifecycle & {
  song_id: string | null;
  title_th: string;
  title_en: string;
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
const parentColumns = "drama_trailer_id, data_path, deleted_at, title_th, title_en, soundtrack_song_id AS song_id";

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
  const parent = await env.DB.prepare(`SELECT ${parentColumns} FROM drama_trailers WHERE drama_trailer_id = ?`)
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
    const thKey = objectKey(parent, identity);
    const storyPath = parent.data_path.story;
    if (storyPath !== `/${thKey.slice(0, thKey.lastIndexOf("/") + 1)}story.txt`) throw integrityError();
    const key = storyPath.slice(1);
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
  const [th, en] = await Promise.all(languages.map((language) => read(env, parent, { drama_trailer_id: id, language })));
  return { drama_trailer_id: id, complete: !!th && !!en, availability: { th: !!th, en: !!en }, documents: { th, en } };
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

async function validateContent(env: Store, parent: Parent, content: StoredDramaContent) {
  const result = dramaContentInput.safeParse(content);
  if (!result.success) {
    throw new ApiError(400, "VALIDATION_ERROR", "Drama content validation failed.", zodErrorDetails(result.error));
  }
  if (parent.song_id) {
    const soundtrack = await getDramaSoundtrack(env.DB, parent.song_id);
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
  return result.data;
}

function serialize(content: StoredDramaContent) {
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
  return withStoryText(env, parent, saved);
}

async function withStoryText(env: Store, parent: Parent, saved: ContentRecord) {
  return saved.drama_content.language === "th"
    ? { ...saved, story_text: await syncDramaStoryText(env, parent, saved) }
    : saved;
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

  const previous = record.drama_content;
  const next = operation === "replace" ? change.content : operation === "update" ? { ...previous, ...change.patch } : previous;
  if (next.drama_trailer_id !== identity.drama_trailer_id || next.language !== identity.language) {
    throw new ApiError(400, "DRAMA_CONTENT_IDENTITY_MISMATCH", "The document identity must match the requested identity.");
  }
  if (operation === "update" && (next.title === undefined || next.music_template === undefined)) {
    throw new ApiError(409, "DRAMA_CONTENT_MIGRATION_REQUIRED", "Upgrade legacy content with a canonical PUT or a patch supplying title and music_template.");
  }
  const content = operation === "delete" || operation === "restore" ? previous : await validateContent(env, parent, next);
  const saved = await persist(env, parent, content,
    operation === "delete" ? nowIso() : null, current);
  return withStoryText(env, parent, saved);
}

type Listed = { parent: Parent; identity: DramaContentIdentity; object: R2Object };

async function inventory(env: Store, id?: string) {
  const storage = bucket(env);
  const parents = id ? [await getParent(env, id)] :
    (await env.DB.prepare(`SELECT ${parentColumns} FROM drama_trailers LIMIT 10001`).all<ParentRow>()).results.map(fromParentRow);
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
