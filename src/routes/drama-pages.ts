import { Hono, type Context } from "hono";
import { ApiError } from "../lib/errors";
import { parseJsonBody, parseParams, parseQuery, readExpectedVersion, setRecordHeaders } from "../lib/http";
import { dramaContentWriteTag } from "../schemas/drama-content.schema";
import { dramaPageDocument, dramaPageId, dramaPageIdentity, dramaPageList, dramaPagePatch } from "../schemas/drama-page.schema";
import { getPersonQuerySchema } from "../schemas/query.schema";
import { regenerateDramaOverview } from "../services/drama-overview.service";
import { getDramaPageContent, type DramaPageContentChange } from "../services/drama-page-content.service";
import { createDramaPage, getDramaPage, listDramaPages } from "../services/drama-page.service";
import { dramaPageWriter, unwrapDramaWrite } from "../services/drama-writes";
import type { AppContext } from "../types/env";

export const dramaPagePath = "/v1/drama";
export const dramaPageRoutes = new Hono<AppContext>();
const item = "/:drama_id";
const documentItem = `${item}/:language` as const;

function setDocumentTag(c: Context<AppContext>, tag: string) {
  c.header("ETag", tag);
  c.header("Cache-Control", "no-store, no-transform");
}

function expectedTag(c: Context<AppContext>) {
  const header = c.req.header("If-Match");
  if (!header) throw new ApiError(428, "PRECONDITION_REQUIRED", "Send the current write ETag in If-Match.");
  const parsed = dramaContentWriteTag.safeParse(header);
  if (!parsed.success) throw new ApiError(400, "INVALID_ETAG", "If-Match must contain one strong write ETag.");
  return parsed.data;
}

async function changePage(c: Context<AppContext>, operation: "delete" | "restore") {
  const { drama_id } = parseParams(c, dramaPageId);
  const data = await unwrapDramaWrite(dramaPageWriter(c.env, drama_id).changePage(drama_id, readExpectedVersion(c), operation));
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
}

async function changeDocument(c: Context<AppContext>, operation: DramaPageContentChange["operation"]) {
  const identity = parseParams(c, dramaPageIdentity);
  const tag = expectedTag(c);
  const change: DramaPageContentChange = operation === "replace" ? { operation, document: await parseJsonBody(c, dramaPageDocument) }
    : operation === "update" ? { operation, patch: await parseJsonBody(c, dramaPagePatch) }
    : { operation };
  const data = await unwrapDramaWrite(dramaPageWriter(c.env, identity.drama_id).changePageContent(identity, tag, change));
  setDocumentTag(c, data.meta.write_etag);
  return c.json({ data });
}

dramaPageRoutes.get("/", async (c) => c.json(await listDramaPages(c.env.DB, parseQuery(c, dramaPageList))));
dramaPageRoutes.post("/overview", async (c) => c.json({ data: await regenerateDramaOverview(c.env) }));
dramaPageRoutes.post("/", async (c) => {
  const { drama_id } = await parseJsonBody(c, dramaPageId);
  const data = await createDramaPage(c.env.DB, drama_id);
  setRecordHeaders(c, data.meta.version);
  c.header("Location", `${dramaPagePath}/${drama_id}`);
  return c.json({ data }, 201);
});

dramaPageRoutes.get(item, async (c) => {
  const { drama_id } = parseParams(c, dramaPageId);
  const { include_deleted } = parseQuery(c, getPersonQuerySchema);
  const data = await getDramaPage(c.env.DB, drama_id, include_deleted);
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
});
dramaPageRoutes.delete(item, (c) => changePage(c, "delete"));
dramaPageRoutes.post(`${item}/restore`, (c) => changePage(c, "restore"));

dramaPageRoutes.post(documentItem, async (c) => {
  const identity = parseParams(c, dramaPageIdentity);
  const document = await parseJsonBody(c, dramaPageDocument);
  const { drama_id, language } = identity;
  const data = await unwrapDramaWrite(dramaPageWriter(c.env, drama_id).createPageContent(identity, document));
  setDocumentTag(c, data.meta.write_etag);
  c.header("Location", `${dramaPagePath}/${drama_id}/${language}`);
  return c.json({ data }, 201);
});
dramaPageRoutes.get(documentItem, async (c) => {
  const identity = parseParams(c, dramaPageIdentity);
  const { include_deleted } = parseQuery(c, getPersonQuerySchema);
  const data = await getDramaPageContent(c.env, identity, include_deleted);
  setDocumentTag(c, data.meta.write_etag);
  return c.json({ data });
});
dramaPageRoutes.put(documentItem, (c) => changeDocument(c, "replace"));
dramaPageRoutes.patch(documentItem, (c) => changeDocument(c, "update"));
dramaPageRoutes.delete(documentItem, (c) => changeDocument(c, "delete"));
dramaPageRoutes.post(`${documentItem}/restore`, (c) => changeDocument(c, "restore"));
