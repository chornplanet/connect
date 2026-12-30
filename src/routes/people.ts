import { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../types/env";
import { ApiError } from "../lib/errors";
import {
  parseJsonBody,
  parseParams,
  parseQuery,
  readExpectedVersion,
  setRecordHeaders,
} from "../lib/http";
import {
  changesQuerySchema,
  getPersonQuerySchema,
  listQuerySchema,
  peopleIdParamSchema,
  searchQuerySchema,
} from "../schemas/query.schema";
import {
  patchPersonSchema,
  personInputSchema,
  syncRequestSchema,
} from "../schemas/people.schema";
import {
  createPerson,
  deletePerson,
  getChanges,
  getPerson,
  getStatistics,
  listPeople,
  searchPeople,
  updatePerson,
} from "../services/people.service";
import { processSync } from "../services/sync.service";

export const peopleRoutes = new Hono<AppContext>();

const createPersonQuerySchema = z.object({
  reference_image: z.string().max(255).regex(/^\/assets\/wonderverse\/desktop\/[a-z0-9]+(?:-[a-z0-9]+)*\.webp$/).optional(),
});

peopleRoutes.get("/", async (c) => {
  const query = parseQuery(c, listQuerySchema);
  const result = await listPeople(c.env.DB, query);
  return c.json(result);
});

peopleRoutes.get("/search", async (c) => {
  const query = parseQuery(c, searchQuerySchema);
  const result = await searchPeople(c.env.DB, query);
  return c.json({
    ...result,
    query: { q: query.q, lang: query.lang },
  });
});

peopleRoutes.get("/statistics", async (c) => {
  const statistics = await getStatistics(c.env.DB);
  return c.json({ data: statistics });
});

peopleRoutes.get("/changes", async (c) => {
  const query = parseQuery(c, changesQuerySchema);
  const result = await getChanges(c.env.DB, query.cursor, query.limit);
  return c.json(result);
});

peopleRoutes.post("/sync", async (c) => {
  const body = await parseJsonBody(c, syncRequestSchema);
  const result = await processSync(c.env.DB, body);
  c.header("Cache-Control", "no-store");
  return c.json(result);
});

peopleRoutes.post("/", async (c) => {
  const input = await parseJsonBody(c, personInputSchema);
  const { reference_image } = parseQuery(c, createPersonQuerySchema);
  let referenceImage: string | undefined;
  if (reference_image) {
    const assets = c.env.DRAMA_ASSET_BUCKET;
    if (!assets) throw new ApiError(503, "ASSETS_UNAVAILABLE", "The asset bucket is not configured.");

    const key = reference_image.slice("/assets/".length);
    const asset = await assets.head(key);
    if (!asset?.size || asset.httpMetadata?.contentType !== "image/webp" || asset.customMetadata?.deleted_at) {
      throw new ApiError(409, "ASSET_NOT_VERIFIED", "The Wonderverse image could not be verified.");
    }
    referenceImage = `https://assets.chornplanet.com/${key}`;
  }
  const outcome = await createPerson(c.env.DB, input, { referenceImage });
  setRecordHeaders(c, outcome.record.meta.version);
  c.header("Location", `/v1/people/${encodeURIComponent(outcome.record.person.people_id)}`);
  return c.json({ data: outcome.record }, 201);
});

peopleRoutes.get("/:people_id", async (c) => {
  const { people_id } = parseParams(c, peopleIdParamSchema);
  const query = parseQuery(c, getPersonQuerySchema);
  const record = await getPerson(c.env.DB, people_id, query.include_deleted === true);
  setRecordHeaders(c, record.meta.version);
  return c.json({ data: record });
});

peopleRoutes.patch("/:people_id", async (c) => {
  const { people_id } = parseParams(c, peopleIdParamSchema);
  const expectedVersion = readExpectedVersion(c);
  const patch = await parseJsonBody(c, patchPersonSchema);
  const outcome = await updatePerson(c.env.DB, people_id, patch, expectedVersion);
  setRecordHeaders(c, outcome.record.meta.version);
  return c.json({ data: outcome.record });
});

peopleRoutes.delete("/:people_id", async (c) => {
  const { people_id } = parseParams(c, peopleIdParamSchema);
  const expectedVersion = readExpectedVersion(c);
  const outcome = await deletePerson(c.env.DB, people_id, expectedVersion);
  setRecordHeaders(c, outcome.record.meta.version);
  return c.json({ data: outcome.record });
});
