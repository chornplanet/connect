import { DurableObject } from "cloudflare:workers";
import { ApiError, isApiError } from "../lib/errors";
import type { DramaContent, DramaContentIdentity } from "../schemas/drama-content.schema";
import type { AppEnv } from "../types/env";
import { changeDramaContent, createDramaContent, hasDramaContent, syncDramaStoryText, type ContentChange } from "./drama-content.service";
import { changeDramaTrailer, getDramaTrailer } from "./drama-trailer.service";

type TrailerChange = Parameters<typeof changeDramaTrailer>[3];
type WriteResult<T> = { ok: true; data: T } |
  { ok: false; status: number; code: string; message: string; details?: unknown };

export class DramaWrites extends DurableObject<AppEnv> {
  private pending = Promise.resolve();

  private async run<T>(operation: () => Promise<T>): Promise<WriteResult<T>> {
    // Yield between requests without holding the Durable Object input gate across R2/D1 I/O.
    const previous = this.pending;
    let release!: () => void;
    this.pending = new Promise<void>((resolve) => { release = resolve; });
    try {
      await previous;
      return { ok: true, data: await operation() };
    } catch (error) {
      if (!isApiError(error)) throw error;
      const { status, code, message, details } = error;
      return { ok: false, status, code, message, details };
    } finally {
      release();
    }
  }

  createContent(content: DramaContent) {
    return this.run(() => createDramaContent(this.env, content));
  }

  changeContent(identity: DramaContentIdentity, etag: string, change: ContentChange) {
    return this.run(() => changeDramaContent(this.env, identity, etag, change));
  }

  changeTrailer(id: string, version: number, change: TrailerChange) {
    return this.run(async () => {
      if (change.operation === "update" && change.patch.year !== undefined) {
        const current = await getDramaTrailer(this.env.DB, id, true);
        if (current.meta.version === version && !current.meta.deleted_at && current.drama_trailer.year !== change.patch.year
            && await hasDramaContent(this.env, current.drama_trailer)) {
          throw new ApiError(409, "DRAMA_TRAILER_YEAR_HAS_CONTENT", "The year is locked while either language document exists.");
        }
      }
      const saved = await changeDramaTrailer(this.env.DB, id, version, change);
      if (this.env.DRAMA_CONTENT_BUCKET && (change.operation !== "update" ||
          change.patch.title_th !== undefined || change.patch.title_en !== undefined || change.patch.soundtrack !== undefined)) {
        const { drama_trailer_id, data_path, title_th, title_en, soundtrack } = saved.drama_trailer;
        await syncDramaStoryText(this.env, {
          drama_trailer_id, data_path, title_th, title_en, song_id: soundtrack.song_id, deleted_at: saved.meta.deleted_at,
        });
      }
      return saved;
    });
  }
}

export function dramaWriter(env: AppEnv, id: string) {
  if (!env.DRAMA_WRITES) {
    throw new ApiError(503, "DRAMA_CONTENT_STORAGE_UNAVAILABLE", "Drama write coordination is not configured.");
  }
  return env.DRAMA_WRITES.getByName(id);
}

export async function unwrapDramaWrite<T>(result: Promise<WriteResult<T>>) {
  const response = await result;
  if (!response.ok) throw new ApiError(response.status, response.code, response.message, response.details);
  return response.data;
}
