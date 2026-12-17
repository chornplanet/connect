import { ApiError, isApiError } from "../lib/errors";
import { MAX_BODY_BYTES, nowIso } from "../lib/http";
import { dramaContentLanguage } from "../schemas/drama-content.schema";
import {
  dramaPageDocument, type DramaPageDocument, type DramaPageDocumentRecord, type DramaPageIdentity, type DramaPagePatch,
  type DramaPageRecord,
} from "../schemas/drama-page.schema";
import type { AppEnv } from "../types/env";
import { getDramaPage, setDramaPageReadiness } from "./drama-page.service";

type Store = Pick<AppEnv, "DB" | "DRAMA_CONTENT_BUCKET">;
export type DramaPageContentChange =
  | { operation: "replace"; document: DramaPageDocument }
  | { operation: "update"; patch: DramaPagePatch }
  | { operation: "delete" | "restore" };

const contentType = "application/json; charset=utf-8";

function bucket(env: Store) {
  if (!env.DRAMA_CONTENT_BUCKET) {
    throw new ApiError(503, "DRAMA_PAGE_STORAGE_UNAVAILABLE", "Drama page storage is not configured.");
  }
  return env.DRAMA_CONTENT_BUCKET;
}

function objectKey(page: DramaPageRecord, language: DramaPageIdentity["language"]) {
  return page.drama.data_path[language].slice(1);
}

function notFound() {
  return new ApiError(404, "NOT_FOUND", "Drama page document not found.");
}

function verificationFailed() {
  return new ApiError(502, "DRAMA_PAGE_VERIFICATION_FAILED", "Drama page document could not be verified. Read the current document before retrying.");
}

function matches(document: DramaPageDocument, identity: DramaPageIdentity) {
  return document.drama_id === identity.drama_id && document.language === identity.language;
}

function requireMatchingIdentity(document: DramaPageDocument, identity: DramaPageIdentity) {
  if (!matches(document, identity)) {
    throw new ApiError(400, "DRAMA_PAGE_IDENTITY_MISMATCH", "The document identity must match the requested identity.");
  }
}

function deletedAt(object: R2Object) {
  return object.customMetadata?.deleted_at ?? null;
}

function writeTag(object: R2Object) {
  return `"${object.etag}:${object.version}"`;
}

function conflict(object: R2Object | null) {
  return new ApiError(409, "ETAG_CONFLICT", "Document changed. Read and review it before retrying.", {
    current_write_etag: object ? writeTag(object) : null,
  });
}

async function toRecord(
  object: R2ObjectBody, page: DramaPageRecord, identity: DramaPageIdentity, expectedText?: string,
): Promise<DramaPageDocumentRecord> {
  if (object.size > MAX_BODY_BYTES || object.key !== objectKey(page, identity.language)) {
    await object.body.cancel();
    throw verificationFailed();
  }
  const text = await object.text();
  if (expectedText !== undefined && text !== expectedText) throw verificationFailed();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw verificationFailed();
  }
  const result = dramaPageDocument.safeParse(raw);
  if (!result.success || !matches(result.data, identity)) throw verificationFailed();
  return {
    document: result.data,
    meta: {
      object_key: object.key,
      etag: object.etag,
      write_etag: writeTag(object),
      size_bytes: object.size,
      uploaded_at: object.uploaded.toISOString(),
      deleted_at: deletedAt(object),
      parent_deleted_at: page.meta.deleted_at,
    },
  };
}

async function read(storage: R2Bucket, page: DramaPageRecord, identity: DramaPageIdentity, includeDeleted = false) {
  const object = await storage.get(objectKey(page, identity.language));
  if (!object) return null;
  if (!includeDeleted && deletedAt(object)) {
    await object.body.cancel();
    return null;
  }
  return toRecord(object, page, identity);
}

export async function getDramaPageContent(env: Store, identity: DramaPageIdentity, includeDeleted = false) {
  const page = await getDramaPage(env.DB, identity.drama_id, includeDeleted);
  const record = await read(bucket(env), page, identity, includeDeleted);
  if (!record) throw notFound();
  return record;
}

type DocumentRecord = Awaited<ReturnType<typeof toRecord>>;

export async function verifyDramaPageReadiness(env: Store, page: DramaPageRecord, saved?: DocumentRecord) {
  const storage = bucket(env);
  const documents = await Promise.all(dramaContentLanguage.options.map(async (language) => {
    if (saved?.document.language === language) return saved.meta.deleted_at === null;
    try {
      return !!await read(storage, page, { drama_id: page.drama.drama_id, language });
    } catch (error) {
      if (isApiError(error) && error.code === "DRAMA_PAGE_VERIFICATION_FAILED") return false;
      throw error;
    }
  }));
  return documents.every(Boolean);
}

async function refreshReadiness(env: Store, page: DramaPageRecord, saved?: DocumentRecord) {
  const id = page.drama.drama_id;
  try {
    const ready = page.meta.deleted_at === null && !saved?.meta.deleted_at && await verifyDramaPageReadiness(env, page, saved);
    await setDramaPageReadiness(env.DB, id, ready);
    return ready;
  } catch (error) {
    console.error("Drama page readiness check failed.", { drama_id: id, error: String(error) });
    throw new ApiError(503, "DRAMA_PAGE_READINESS_UNAVAILABLE", "Readiness could not be synchronized. Read the document before retrying.");
  }
}

async function persist(
  env: Store, page: DramaPageRecord, document: DramaPageDocument, deleted: string | null, previous?: R2Object,
) {
  const storage = bucket(env);
  const key = objectKey(page, document.language);
  const text = `${JSON.stringify(document, null, 2)}\n`;
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Serialized drama page JSON is too large.");
  }

  // Fail closed across D1/R2 if a write cannot be verified or readiness cannot be promoted.
  if (page.drama.is_cdn) await setDramaPageReadiness(env.DB, document.drama_id, false);
  const saved = await storage.put(key, text, {
    onlyIf: previous ? { etagMatches: previous.etag } : new Headers({ "If-None-Match": "*" }),
    httpMetadata: { contentType },
    customMetadata: deleted === null ? {} : { deleted_at: deleted },
  });
  if (!saved) {
    // A retry after an interrupted create can reconcile readiness without overwriting the object.
    await refreshReadiness(env, page);
    if (previous) throw conflict(await storage.head(key));
    throw new ApiError(409, "DUPLICATE_DRAMA_PAGE_DOCUMENT", "A document already exists for this drama ID and language.");
  }
  const verified = await storage.get(key);
  if (!verified) throw verificationFailed();
  if (verified.version !== saved.version || verified.etag !== saved.etag || verified.size !== saved.size ||
      verified.httpMetadata?.contentType !== contentType || deletedAt(verified) !== deleted) {
    await verified.body.cancel();
    throw verificationFailed();
  }
  const record = await toRecord(verified, page, { drama_id: document.drama_id, language: document.language }, text);
  return { ...record, is_cdn: await refreshReadiness(env, page, record) };
}

// Both writes run in the per-page coordinator, alongside registry lifecycle changes.
export async function createDramaPageContent(env: Store, identity: DramaPageIdentity, document: DramaPageDocument) {
  requireMatchingIdentity(document, identity);
  const page = await getDramaPage(env.DB, identity.drama_id);
  return persist(env, page, document, null);
}

export async function changeDramaPageContent(env: Store, identity: DramaPageIdentity, tag: string, change: DramaPageContentChange) {
  const { operation } = change;
  if (operation === "replace") requireMatchingIdentity(change.document, identity);
  const page = await getDramaPage(env.DB, identity.drama_id, operation === "delete");
  const current = await bucket(env).get(objectKey(page, identity.language));
  if (!current) throw notFound();
  const record = await toRecord(current, page, identity);
  if (writeTag(current) !== tag) throw conflict(current);
  if (operation === "restore" && !record.meta.deleted_at) {
    throw new ApiError(409, "DRAMA_PAGE_DOCUMENT_NOT_DELETED", "Drama page document is already active.");
  }
  if (operation !== "restore" && record.meta.deleted_at) throw notFound();

  const document = operation === "replace" ? change.document
    : operation === "update" ? { ...record.document, ...change.patch }
    : record.document;
  return persist(env, page, document, operation === "delete" ? nowIso() : null, current);
}
