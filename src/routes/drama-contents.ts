import { Hono } from "hono";
import { parseJsonBody, parseParams, parseQuery, readExpectedVersion, setRecordHeaders } from "../lib/http";
import {
  dramaContentIdentity, dramaContentInput, dramaContentList, dramaContentPatch, dramaContentSearch,
} from "../schemas/drama-content.schema";
import { getPersonQuerySchema } from "../schemas/query.schema";
import {
  changeDramaContent, checkDuplicateDramaContent, createDramaContent,
  getDramaContent, getDramaContentStatistics, listDramaContents,
} from "../services/drama-content.service";
import type { AppContext } from "../types/env";

export const dramaContentPath = "/v1/drama/contents";
export const dramaContentRoutes = new Hono<AppContext>();
const item = "/:drama_trailer_id/:language";

dramaContentRoutes.get("/", async (c) => c.json(await listDramaContents(c.env.DB, parseQuery(c, dramaContentList))));
dramaContentRoutes.get("/search", async (c) => c.json(await listDramaContents(c.env.DB, parseQuery(c, dramaContentSearch))));
dramaContentRoutes.get("/statistics", async (c) => c.json({ data: await getDramaContentStatistics(c.env.DB) }));

dramaContentRoutes.post("/check-duplicate", async (c) => {
  const identity = await parseJsonBody(c, dramaContentIdentity);
  return c.json({ data: await checkDuplicateDramaContent(c.env.DB, identity) });
});

dramaContentRoutes.post("/", async (c) => {
  const data = await createDramaContent(c.env.DB, await parseJsonBody(c, dramaContentInput));
  const { drama_trailer_id, language } = data.drama_content;
  setRecordHeaders(c, data.meta.version);
  c.header("Location", `${dramaContentPath}/${encodeURIComponent(drama_trailer_id)}/${language}`);
  return c.json({ data }, 201);
});

dramaContentRoutes.get(item, async (c) => {
  const identity = parseParams(c, dramaContentIdentity);
  const { include_deleted } = parseQuery(c, getPersonQuerySchema);
  const data = await getDramaContent(c.env.DB, identity, include_deleted);
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
});

dramaContentRoutes.patch(item, async (c) => {
  const identity = parseParams(c, dramaContentIdentity);
  const version = readExpectedVersion(c);
  const patch = await parseJsonBody(c, dramaContentPatch);
  const data = await changeDramaContent(c.env.DB, identity, version, { operation: "update", patch });
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
});

dramaContentRoutes.delete(item, async (c) => {
  const identity = parseParams(c, dramaContentIdentity);
  const data = await changeDramaContent(c.env.DB, identity, readExpectedVersion(c), { operation: "delete" });
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
});

dramaContentRoutes.post(`${item}/restore`, async (c) => {
  const identity = parseParams(c, dramaContentIdentity);
  const data = await changeDramaContent(c.env.DB, identity, readExpectedVersion(c), { operation: "restore" });
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
});
