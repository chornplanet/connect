import { WorkerEntrypoint } from "cloudflare:workers";
import { z } from "zod";
import { MAX_BODY_BYTES } from "../lib/http";
import type { AppEnv } from "../types/env";
import { dramaOverviewId, dramaOverviewKey } from "./drama-overview.service";

const localizedPaths = z.object({ en: z.string(), th: z.string() });
const overviewSchema = z.object({
  id: z.literal(dramaOverviewId),
  years: z.array(z.object({
    id: z.string(),
    data_path: localizedPaths,
    active_trailers: z.array(z.object({
      drama_trailer_id: z.string(),
      data_path: localizedPaths.extend({ image: z.string(), video: z.string() }),
    })),
  })),
});
const publicationPath = /^\/drama\/(life-story-\d+)\/(?:([a-z0-9]+(?:-[a-z0-9]+)*)\/)?(?:en|th|image|video)\.json$/;

function notFound() {
  return Response.json({ error: "JSON file not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
}

function unavailable() {
  return Response.json({ error: "Drama publication is unavailable" }, {
    status: 503, headers: { "Cache-Control": "no-store" },
  });
}

export class DramaPublication extends WorkerEntrypoint<AppEnv> {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return Response.json({ error: "Method not allowed" }, { status: 405, headers: { Allow: "GET, HEAD" } });
    }

    const { pathname } = new URL(request.url);
    const match = publicationPath.exec(pathname);
    if (!match) return notFound();
    const [, yearId, trailerId] = match;

    const bucket = this.env.DRAMA_CONTENT_BUCKET;
    if (!bucket) return unavailable();
    const overview = await bucket.get(dramaOverviewKey);
    if (!overview) return unavailable();
    if (overview.size > MAX_BODY_BYTES || overview.customMetadata?.deleted_at) {
      await overview.body.cancel();
      return unavailable();
    }
    const raw = await overview.json().catch(() => null);
    const parsed = overviewSchema.safeParse(raw);
    if (!parsed.success) return unavailable();

    const year = parsed.data.years.find(({ id }) => id === yearId);
    const paths = trailerId
      ? year?.active_trailers.find(({ drama_trailer_id }) => drama_trailer_id === trailerId)?.data_path
      : year?.data_path;
    if (!paths || !Object.values(paths).includes(pathname)) return notFound();

    const key = pathname.slice(1);
    const download = request.method === "GET" ? await bucket.get(key) : null;
    const object = request.method === "HEAD" ? await bucket.head(key) : download;
    if (!object || object.customMetadata?.deleted_at) {
      await download?.body.cancel();
      return notFound();
    }

    return new Response(download?.body, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "private, max-age=300",
        "X-Content-Source": "cloudflare-r2",
      },
    });
  }
}
