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
  return songTitle && artist ? { songTitle, artist } : null;
}

export async function saveDramaStoryText(bucket: R2Bucket, key: string, text: string) {
  const size = new TextEncoder().encode(text).byteLength;
  if (size > MAX_BODY_BYTES) throw new Error("Generated story.txt exceeds the storage limit.");
  const saved = await bucket.put(key, text, { httpMetadata });
  const verified = await bucket.get(key);
  if (!saved || !verified || verified.key !== key || verified.version !== saved.version || verified.etag !== saved.etag ||
      verified.size !== size || verified.httpMetadata?.contentType !== httpMetadata.contentType ||
      verified.httpMetadata?.contentLanguage !== httpMetadata.contentLanguage) {
    await verified?.body.cancel();
    throw new Error("story.txt storage metadata could not be verified.");
  }
  const storedText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await verified.arrayBuffer());
  if (storedText !== text) throw new Error("story.txt read-back differs from the generated text.");
  return { etag: verified.etag, size_bytes: verified.size };
}
