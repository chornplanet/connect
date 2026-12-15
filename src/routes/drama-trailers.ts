import { Hono } from "hono";
import { parseJsonBody, parseParams, parseQuery, readExpectedVersion, setRecordHeaders } from "../lib/http";
import {
  dramaTrailerIdInput, dramaTrailerInput, dramaTrailerList, dramaTrailerPatch, dramaTrailerSearch,
} from "../schemas/drama-trailer.schema";
import { getPersonQuerySchema } from "../schemas/query.schema";
import {
  checkDuplicateDramaTrailer, createDramaTrailer,
  getDramaTrailer, getDramaTrailerStatistics, listDramaTrailers,
} from "../services/drama-trailer.service";
import { dramaWriter, unwrapDramaWrite } from "../services/drama-writes";
import type { AppContext } from "../types/env";

export const dramaTrailerPath = "/v1/drama/trailers";
export const dramaTrailerAlias = "/v1/drama_trailers";
export const existingDramaTrailerPath = "/api/drama/trailers";
export const dramaTrailerRoutes = new Hono<AppContext>();

dramaTrailerRoutes.get("/", async (c) => c.json(await listDramaTrailers(c.env.DB, parseQuery(c, dramaTrailerList))));
dramaTrailerRoutes.get("/search", async (c) => c.json(await listDramaTrailers(c.env.DB, parseQuery(c, dramaTrailerSearch))));
dramaTrailerRoutes.get("/statistics", async (c) => c.json({ data: await getDramaTrailerStatistics(c.env.DB) }));

dramaTrailerRoutes.post("/check-duplicate", async (c) => {
  const { drama_trailer_id } = await parseJsonBody(c, dramaTrailerIdInput);
  return c.json({ data: await checkDuplicateDramaTrailer(c.env.DB, drama_trailer_id) });
});

dramaTrailerRoutes.post("/", async (c) => {
  const data = await createDramaTrailer(c.env.DB, await parseJsonBody(c, dramaTrailerInput));
  setRecordHeaders(c, data.meta.version);
  c.header("Location", `${c.req.path.replace(/\/$/, "")}/${encodeURIComponent(data.drama_trailer.drama_trailer_id)}`);
  return c.json({ data }, 201);
});

dramaTrailerRoutes.get("/:drama_trailer_id", async (c) => {
  const { drama_trailer_id } = parseParams(c, dramaTrailerIdInput);
  const { include_deleted } = parseQuery(c, getPersonQuerySchema);
  const data = await getDramaTrailer(c.env.DB, drama_trailer_id, include_deleted);
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
});

dramaTrailerRoutes.patch("/:drama_trailer_id", async (c) => {
  const { drama_trailer_id } = parseParams(c, dramaTrailerIdInput);
  const version = readExpectedVersion(c);
  const patch = await parseJsonBody(c, dramaTrailerPatch);
  const data = await unwrapDramaWrite(dramaWriter(c.env, drama_trailer_id).changeTrailer(drama_trailer_id, version, { operation: "update", patch }));
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
});

dramaTrailerRoutes.delete("/:drama_trailer_id", async (c) => {
  const { drama_trailer_id } = parseParams(c, dramaTrailerIdInput);
  const version = readExpectedVersion(c);
  const data = await unwrapDramaWrite(dramaWriter(c.env, drama_trailer_id).changeTrailer(drama_trailer_id, version, { operation: "delete" }));
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
});

dramaTrailerRoutes.post("/:drama_trailer_id/restore", async (c) => {
  const { drama_trailer_id } = parseParams(c, dramaTrailerIdInput);
  const version = readExpectedVersion(c);
  const data = await unwrapDramaWrite(dramaWriter(c.env, drama_trailer_id).changeTrailer(drama_trailer_id, version, { operation: "restore" }));
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
});

dramaTrailerRoutes.post("/:drama_trailer_id/asset-readiness", async (c) => {
  const { drama_trailer_id } = parseParams(c, dramaTrailerIdInput);
  const data = await unwrapDramaWrite(dramaWriter(c.env, drama_trailer_id).refreshAssets(drama_trailer_id));
  return c.json({ data });
});
