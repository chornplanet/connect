import { MAX_BODY_BYTES } from "../lib/http";

const httpMetadata = { contentType: "text/plain; charset=utf-8", contentLanguage: "th" };

export async function getDramaSoundtrack(db: D1Database, songId: string) {
  const song = await db.prepare(`SELECT s.song_name, json_extract(p.en_info, '$.nickname') AS en,
    json_extract(p.th_info, '$.nickname') AS th
    FROM songs s JOIN population p ON p.people_id = s.people_id
    WHERE s.song_id = ? AND s.deleted_at IS NULL AND p.deleted_at IS NULL`)
    .bind(songId).first<{ song_name: string; en: string | null; th: string | null }>();
  const songTitle = song?.song_name.trim();
  const artist = song?.en?.trim() || song?.th?.trim();
  return songTitle && artist ? { songTitle, artist, nicknames: [song?.th ?? null, song?.en ?? null] } : null;
}

async function matchesObject(object: R2ObjectBody, key: string, size: number, text: string, metadata: R2HTTPMetadata) {
  if (object.key !== key || object.size !== size || object.httpMetadata?.contentType !== metadata.contentType ||
      object.httpMetadata?.contentLanguage !== metadata.contentLanguage || object.customMetadata?.deleted_at) {
    await object.body.cancel();
    return false;
  }
  const bytes = await object.arrayBuffer();
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) === text;
  } catch {
    return false;
  }
}

export function saveDramaStoryText(bucket: R2Bucket, key: string, text: string) {
  return saveDerivedDramaObject(bucket, key, text, httpMetadata);
}

export async function verifyDramaStoryText(bucket: R2Bucket, key: string, text: string) {
  const object = await bucket.get(key);
  return !!object && matchesObject(object, key, new TextEncoder().encode(text).byteLength, text, httpMetadata);
}

export async function saveDerivedDramaObject(
  bucket: R2Bucket, key: string, text: string, metadata: R2HTTPMetadata, beforeReplace?: () => Promise<void>,
) {
  const size = new TextEncoder().encode(text).byteLength;
  if (size > MAX_BODY_BYTES) throw new Error("Generated Drama object exceeds the storage limit.");
  const current = await bucket.get(key);
  if (current && await matchesObject(current, key, size, text, metadata)) {
    return { status: "not_modified" as const, etag: current.etag, size_bytes: current.size };
  }
  await beforeReplace?.();
  const saved = await bucket.put(key, text, {
    httpMetadata: metadata,
    onlyIf: current ? { etagMatches: current.etag } : new Headers({ "If-None-Match": "*" }),
  });
  const verified = await bucket.get(key);
  if (!saved || !verified || verified.version !== saved.version || verified.etag !== saved.etag) {
    await verified?.body.cancel();
    throw new Error("Derived object storage metadata could not be verified.");
  }
  if (!await matchesObject(verified, key, size, text, metadata)) throw new Error("Derived object read-back differs.");
  return { status: "generated" as const, etag: verified.etag, size_bytes: verified.size };
}
