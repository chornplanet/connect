import { DurableObject } from "cloudflare:workers";
import { ApiError, isApiError } from "../lib/errors";
import type { DramaContent, DramaContentIdentity } from "../schemas/drama-content.schema";
import type { DramaPageDocument, DramaPageIdentity } from "../schemas/drama-page.schema";
import type { AppEnv } from "../types/env";
import {
  changeDramaContent, createDramaContent, hasDramaContent, syncDramaTrailerContentLifecycle, type ContentChange,
} from "./drama-content.service";
import {
  changeDramaPageContent, createDramaPageContent, verifyDramaPageReadiness, type DramaPageContentChange,
} from "./drama-page-content.service";
import { changeDramaPage } from "./drama-page.service";
import { changeDramaTrailer, getDramaTrailer } from "./drama-trailer.service";
import { refreshDramaAssets } from "./drama-asset.service";
import { cleanDramaBaseImages, verifyDramaWebp } from "./drama-webp.service";
import { regenerateDramaOverview } from "./drama-overview.service";
import { activeHubJob, advanceHubJob, type HubPhase } from "./drama-webp-jobs";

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

  refreshAssets(id: string) {
    return this.run(() => refreshDramaAssets(this.env, id));
  }

  verifyWebp(id: string, preflightYear?: number) {
    return this.run(() => verifyDramaWebp(this.env, id, preflightYear));
  }

  regenerateOverview() {
    return this.run(() => regenerateDramaOverview(this.env));
  }

  reportHubJob(id: string, jobId: string, phase: HubPhase, error: string | null, basePng?: boolean | null) {
    return this.run(async () => {
      const job = await activeHubJob(this.env.DB, id, jobId, phase);
      if (!job) return false;
      let detail = error;
      if (phase === "build") {
        const result = await verifyDramaWebp(this.env, id, job.year, basePng);
        detail = result.status === "completed" ? (basePng == null ? error : null)
          : result.status === "pending_content" ? "FINALIZATION_PENDING_CONTENT"
          : error ?? result.error?.code ?? `FINALIZATION_${result.status.toUpperCase()}`;
      } else if (!detail && phase === "standalone_cleanup") {
        const result = await cleanDramaBaseImages(this.env, id, job.year);
        detail = result.error?.code ?? null;
      }
      await advanceHubJob(this.env.DB, job, detail);
      return phase === "build" && detail === null;
    });
  }

  cleanBaseImages(id: string, expectedYear?: number) {
    return this.run(() => cleanDramaBaseImages(this.env, id, expectedYear));
  }

  createPageContent(identity: DramaPageIdentity, document: DramaPageDocument) {
    return this.run(() => createDramaPageContent(this.env, identity, document));
  }

  changePageContent(identity: DramaPageIdentity, etag: string, change: DramaPageContentChange) {
    return this.run(() => changeDramaPageContent(this.env, identity, etag, change));
  }

  changePage(id: string, version: number, operation: "delete" | "restore") {
    return this.run(() => changeDramaPage(this.env.DB, id, version, operation,
      (record) => verifyDramaPageReadiness(this.env, record)));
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
      if (this.env.DRAMA_CONTENT_BUCKET && change.operation !== "update") {
        const { drama_trailer_id, data_path } = saved.drama_trailer;
        saved.drama_trailer.is_cdn_data = await syncDramaTrailerContentLifecycle(this.env, {
          drama_trailer_id, data_path, deleted_at: saved.meta.deleted_at,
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

export function dramaPageWriter(env: AppEnv, id: string) {
  if (!env.DRAMA_WRITES) {
    throw new ApiError(503, "DRAMA_PAGE_STORAGE_UNAVAILABLE", "Drama write coordination is not configured.");
  }
  return env.DRAMA_WRITES.getByName(`page:${id}`);
}

export function dramaOverviewWriter(env: AppEnv) {
  if (!env.DRAMA_WRITES) {
    throw new ApiError(503, "DRAMA_OVERVIEW_STORAGE_UNAVAILABLE", "Drama overview coordination is not configured.");
  }
  return env.DRAMA_WRITES.getByName("drama:overview");
}

export async function unwrapDramaWrite<T>(result: Promise<WriteResult<T>>) {
  const response = await result;
  if (!response.ok) throw new ApiError(response.status, response.code, response.message, response.details);
  return response.data;
}
