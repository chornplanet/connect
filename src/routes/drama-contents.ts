import { Hono, type Context } from "hono";
import { z } from "zod";
import { ApiError } from "../lib/errors";
import { parseJsonBody, parseParams, parseQuery } from "../lib/http";
import {
  dramaContentIdentity, dramaContentInput, dramaContentList, dramaContentPatch, dramaContentWriteTag,
} from "../schemas/drama-content.schema";
import { dramaTrailerIdInput } from "../schemas/drama-trailer.schema";
import { booleanQuerySchema, getPersonQuerySchema } from "../schemas/query.schema";
import {
  checkDuplicateDramaContent, getBilingualDramaContent, getDramaContent, getDramaContentStatistics,
  listDramaContents, validateDramaContentDraft, type ContentChange,
} from "../services/drama-content.service";
import { dramaWriter, unwrapDramaWrite } from "../services/drama-writes";
import type { AppContext } from "../types/env";

export const dramaContentPath = "/v1/drama/contents";
export const dramaContentAlias = "/v1/drama/drama_contents";
export const dramaContentRoutes = new Hono<AppContext>();
export const dramaContentAliasRoutes = new Hono<AppContext>();
const item = "/:drama_trailer_id/:language";
const createQuery = z.strictObject({ validate_only: booleanQuerySchema });

function setWriteTag(c: Context<AppContext>, tag: string) {
  c.header("ETag", tag);
  // Edge compression can weaken the ETag, making it unusable with If-Match.
  c.header("Cache-Control", "no-store, no-transform");
}

function expectedTag(c: Context<AppContext>) {
  const header = c.req.header("If-Match");
  if (!header) throw new ApiError(428, "PRECONDITION_REQUIRED", "Send the current write ETag in If-Match.");
  const parsed = dramaContentWriteTag.safeParse(header);
  if (!parsed.success) throw new ApiError(400, "INVALID_ETAG", "If-Match must contain one strong write ETag.");
  return parsed.data;
}

async function create(c: Context<AppContext>, routeLanguage?: string) {
  const content = await parseJsonBody(c, dramaContentInput);
  if (routeLanguage !== undefined && routeLanguage !== content.language) {
    throw new ApiError(400, "DRAMA_CONTENT_IDENTITY_MISMATCH", "The requested language must match the document language.");
  }
  if (parseQuery(c, createQuery).validate_only) {
    return c.json({ data: await validateDramaContentDraft(c.env, content) });
  }
  const { drama_trailer_id, language } = content;
  const data = await unwrapDramaWrite(dramaWriter(c.env, drama_trailer_id).createContent(content));
  setWriteTag(c, data.meta.write_etag);
  c.header("Location", `${dramaContentPath}/${drama_trailer_id}/${language}`);
  return c.json({ data }, 201);
}

async function change(c: Context<AppContext>, operation: ContentChange["operation"]) {
  const identity = parseParams(c, dramaContentIdentity);
  const tag = expectedTag(c);
  const change: ContentChange = operation === "update" ? { operation, patch: await parseJsonBody(c, dramaContentPatch) }
    : operation === "replace" ? { operation, content: await parseJsonBody(c, dramaContentInput) }
    : { operation };
  const data = await unwrapDramaWrite(dramaWriter(c.env, identity.drama_trailer_id).changeContent(identity, tag, change));
  setWriteTag(c, data.meta.write_etag);
  return c.json({ data });
}

dramaContentRoutes.get("/", async (c) => c.json(await listDramaContents(c.env, parseQuery(c, dramaContentList))));
dramaContentRoutes.get("/search", () => {
  throw new ApiError(410, "DRAMA_CONTENT_SEARCH_RETIRED", "Full-text search is no longer supported. List by trailer or language.");
});
dramaContentRoutes.get("/statistics", async (c) => c.json({ data: await getDramaContentStatistics(c.env) }));
dramaContentRoutes.post("/check-duplicate", async (c) => c.json({
  data: await checkDuplicateDramaContent(c.env, await parseJsonBody(c, dramaContentIdentity)),
}));

dramaContentRoutes.post("/", (c) => create(c));
dramaContentRoutes.post("/:language", (c) => create(c, c.req.param("language")));
dramaContentAliasRoutes.post("/:language", (c) => create(c, c.req.param("language")));

dramaContentRoutes.get(item, async (c) => {
  const identity = parseParams(c, dramaContentIdentity);
  const { include_deleted } = parseQuery(c, getPersonQuerySchema);
  const data = await getDramaContent(c.env, identity, include_deleted);
  setWriteTag(c, data.meta.write_etag);
  return c.json({ data });
});
dramaContentRoutes.get("/:drama_trailer_id", async (c) => {
  const { drama_trailer_id } = parseParams(c, dramaTrailerIdInput);
  return c.json({ data: await getBilingualDramaContent(c.env, drama_trailer_id) });
});
dramaContentRoutes.put(item, (c) => change(c, "replace"));
dramaContentRoutes.patch(item, (c) => change(c, "update"));
dramaContentRoutes.delete(item, (c) => change(c, "delete"));
dramaContentRoutes.post(`${item}/restore`, (c) => change(c, "restore"));
